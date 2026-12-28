import { expect, spyOn, test } from 'bun:test';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { RuntimeP2P } from '../../../node/network/p2p/p2p';
import { decodeRuntimeEntityInputsEnvelope } from '../../../node/network/p2p/auth/entity-input-envelope';
import { startStandaloneRelayServer } from '../../../node/network/relay/standalone-server';
import {
  closeInfraDb, createEmptyEnv, startP2P, startRuntimeLoop, stopP2PAndWait, stopRuntimeLoopAndWait,
} from '../../../runtime';
import { RuntimeWsClient } from '../../../node/network/p2p/ws-client';
import { canonicalizeRuntimeWsAudience } from '../../../node/network/p2p/ws-protocol';
import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { getErrorCode } from '../../../protocol/errors/coded-error';
import {
  buildCryptographicProfileFixture,
  certifySingleSignerProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';
import {
  assertRuntimeEntityInputsEnvelopeSource,
  signRuntimeEntityInputsEnvelope,
} from '../../../runtime/admit/entity-input-envelope-auth';
import type { RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import { createParty, local, putAccount, START } from '../../helpers/consensus/entity-net';
import { installJurisdictions, makeAccount } from '../../helpers/cross-j';

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 400 && !predicate(); attempt += 1) await Bun.sleep(5);
  expect(predicate()).toBe(true);
};

test('committed output route bootstrap accepts authenticated endpointless user delivery', async () => {
  const sourceSeed = 'relay-route-source';
  const targetSeed = 'relay-route-target';
  const source = createEmptyEnv(sourceSeed, 1);
  const target = createEmptyEnv(targetSeed, 1);
  source.runtimeId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  target.runtimeId = deriveSignerAddressSync(targetSeed, '1').toLowerCase();
  const profile = certifySingleSignerProfileFixture(
    buildCryptographicProfileFixture({
      entityId: deriveSingleSignerFixtureEntityId(targetSeed),
      signingSeed: targetSeed,
      name: 'endpointless user',
      isHub: false,
      runtimeId: target.runtimeId,
      runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(targetSeed).publicKey),
    }),
    targetSeed,
  );
  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'route-test' });
  const relayUrls = [`ws://127.0.0.1:${relay.server.port}`];
  const received: RuntimeEntityInputsEnvelope[] = [];
  const sender = new RuntimeP2P({
    env: source,
    runtimeId: source.runtimeId,
    relayUrls,
    onEntityInputs: () => {},
    onGossipProfiles: () => {},
  });
  const recipient = new RuntimeP2P({
    env: target,
    runtimeId: target.runtimeId,
    relayUrls,
    onEntityInputs: (_from, envelope) => {
      received.push(envelope);
    },
    onGossipProfiles: () => {},
  });
  try {
    sender.connect();
    recipient.connect();
    await waitFor(() => sender.isConnected() && recipient.isConnected());
    await sender.admitSharedProfiles([profile]);
    expect(sender.canDeliver(target.runtimeId)).toBe(true);
    expect(await sender.bootstrapEntityRoutes([profile.entityId], 100)).toBe(true);
    const envelope = decodeRuntimeEntityInputsEnvelope({
      sourceRuntimeId: source.runtimeId,
      sourceRuntimeHeight: 1,
      sourceRuntimeTimestamp: 123,
      entityInputs: [
        {
          entityId: profile.entityId,
          runtimeId: target.runtimeId,
          signerId: deriveSignerAddressSync(targetSeed, '1'),
          entityTxs: [],
        },
      ],
    });
    expect(sender.enqueueEntityInputsDelivery(target.runtimeId, envelope).outcome).toBe('delivered');
    await waitFor(() => received.length === 1);
    expect(
      relay.store.debugEvents.some(event => event.msgType === 'entity_inputs' && event.status === 'delivered'),
    ).toBe(true);
  } finally {
    await Promise.all([sender.closeAndWait(), recipient.closeAndWait()]);
    relay.close();
  }
});

test('changing the relay list preserves a shared session and waits for a removed transport', async () => {
  const first = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'relay-first' });
  const second = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'relay-second' });
  const a = `ws://127.0.0.1:${first.server.port}`;
  const b = `ws://127.0.0.1:${second.server.port}`;
  const sourceSeed = 'relay-list-source';
  const targetSeed = 'relay-list-target';
  const sourceId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  const targetId = deriveSignerAddressSync(targetSeed, '1').toLowerCase();
  const source = createEmptyEnv(sourceSeed, 1);
  const target = createEmptyEnv(targetSeed, 1);
  const received: number[] = [];
  const sender = new RuntimeP2P({
    env: source, runtimeId: sourceId, relayUrls: [a], onEntityInputs: () => {}, onGossipProfiles: () => {},
  });
  const recipient = new RuntimeP2P({
    env: target, runtimeId: targetId, relayUrls: [a, b], onGossipProfiles: () => {},
    onEntityInputs: (_from, envelope) => { received.push(envelope.sourceRuntimeHeight); },
  });
  const profile = certifySingleSignerProfileFixture(buildCryptographicProfileFixture({
    entityId: deriveSingleSignerFixtureEntityId(targetSeed), signingSeed: targetSeed, name: 'recipient',
    isHub: false, runtimeId: targetId, runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(targetSeed).publicKey),
  }), targetSeed);
  const send = (height: number) => {
    const envelope = decodeRuntimeEntityInputsEnvelope({
      sourceRuntimeId: sourceId, sourceRuntimeHeight: height, sourceRuntimeTimestamp: 100 + height,
      entityInputs: [{ entityId: profile.entityId, runtimeId: targetId, signerId: targetId, entityTxs: [] }],
    });
    expect(sender.enqueueEntityInputsDelivery(targetId, envelope).outcome).toBe('delivered');
  };
  try {
    sender.connect();
    recipient.connect();
    await waitFor(() => sender.isConnected() && recipient.isConnected() && !recipient.isConnecting());
    await sender.admitSharedProfiles([profile]);
    const original = first.store.clients.get(sourceId);
    expect(original).toBeDefined();
    send(1);
    sender.updateConfig({ relayUrls: [a, b] });
    expect(sender.isConnected()).toBe(true);
    send(2);
    await waitFor(() => received.length === 2 && second.store.clients.has(sourceId) && !sender.isConnecting());
    expect(first.store.clients.get(sourceId)).toBe(original);
    const retained = second.store.clients.get(sourceId);
    sender.updateConfig({ relayUrls: [b] });
    sender.updateConfig({ relayUrls: [a, b] });
    // No event loop turn has elapsed for the old A socket's close handshake.
    expect(sender.getRelayClientCount()).toBe(1);
    send(3);
    await waitFor(() => received.length === 3 && first.store.clients.has(sourceId) && sender.getRelayClientCount() === 2);
    expect(second.store.clients.get(sourceId)).toBe(retained);
    expect(received).toEqual([1, 2, 3]);
  } finally {
    await Promise.all([sender.closeAndWait(), recipient.closeAndWait(), closeInfraDb(source), closeInfraDb(target)]);
    first.close();
    second.close();
  }
});

test('a relay restart gives live Runtimes one new session each and delivers the committed outbox', async () => {
  const sourceSeed = 'relay-restart-source';
  const targetSeed = 'relay-restart-target';
  const source = createEmptyEnv(sourceSeed, 1);
  const target = createEmptyEnv(targetSeed, 1);
  source.runtimeId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  target.runtimeId = deriveSignerAddressSync(targetSeed, '1').toLowerCase();
  const profile = certifySingleSignerProfileFixture(
    buildCryptographicProfileFixture({
      entityId: deriveSingleSignerFixtureEntityId(targetSeed),
      signingSeed: targetSeed,
      name: 'user behind a restarted relay',
      isHub: false,
      runtimeId: target.runtimeId,
      runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(targetSeed).publicKey),
    }),
    targetSeed,
  );
  let relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'restart-test' });
  const port = relay.server.port!;
  const relayUrls = [`ws://127.0.0.1:${port}/`];
  const received: RuntimeEntityInputsEnvelope[] = [];
  const recipient = new RuntimeP2P({
    env: target,
    runtimeId: target.runtimeId,
    relayUrls,
    onEntityInputs: (_from, envelope) => { received.push(envelope); },
    onGossipProfiles: () => {},
  });
  // The random part of the pause is fixed, so the recipient returns before the sender.
  const random = spyOn(Math, 'random').mockReturnValue(0.999);
  try {
    const sender = startP2P(source, { relayUrls, signerId: '1' });
    if (!sender) throw new Error('TEST_P2P_MISSING');
    await waitFor(() => sender.isConnected());
    await sender.admitSharedProfiles([profile]);
    startRuntimeLoop(source);
    const announced = spyOn(sender, 'announceLocalProfiles');
    expect(sender.getReconnectState()).toBeNull();

    relay.close();
    await waitFor(() => !sender.isConnected() && sender.getReconnectState() !== null);
    expect(sender.getReconnectState()).toMatchObject({ attempt: 1, olderSessionOpen: false });
    // Work committed during the outage waits in the outbox.
    source.state.height = 1;
    source.state.timestamp = 1;
    source.pendingNetworkOutputs = [{
      entityId: profile.entityId, signerId: deriveSignerAddressSync(targetSeed, '1'),
      runtimeId: target.runtimeId, entityTxs: [], sourceRuntimeFrame: { height: 1, timestamp: 1 },
    }];
    // The other Runtime starts while the server is down.
    random.mockReturnValue(0);
    recipient.connect();
    await waitFor(() => recipient.getReconnectState() !== null);

    relay = startStandaloneRelayServer({ host: '127.0.0.1', port, serverId: 'restart-test' });
    await waitFor(() => received.length === 1 && source.pendingNetworkOutputs?.length === 0);
    expect(received[0]).toMatchObject({
      sourceRuntimeId: source.runtimeId, sourceRuntimeHeight: 1,
      entityInputs: [{ entityId: profile.entityId, runtimeId: target.runtimeId }],
    });
    expect([...relay.store.clients.keys()].sort()).toEqual([source.runtimeId, target.runtimeId].sort());
    expect([sender.getRelayClientCount(), recipient.getRelayClientCount()]).toEqual([1, 1]);
    expect(announced).toHaveBeenCalled();
    expect([sender.getReconnectState(), recipient.getReconnectState()]).toEqual([null, null]);
    expect(source.infrastructure?.operatorStatus).toBeUndefined();
  } finally {
    random.mockRestore();
    await stopRuntimeLoopAndWait(source, 1_000);
    await Promise.all([stopP2PAndWait(source), recipient.closeAndWait()]);
    await closeInfraDb(source);
    relay.close();
  }
}, 15_000);

test('an authenticated relay cannot authorize delivery without a verified recipient encryption key', async () => {
  const seed = 'p2p-recipient-readiness';
  const env = createEmptyEnv(seed, 1);
  const sourceRuntimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  const targetRuntimeId = deriveSignerAddressSync('p2p-recipient-missing', '1').toLowerCase();
  const received: unknown[] = [];
  const profilesReceived: unknown[] = [];
  const relay = startStandaloneRelayServer({
    host: '127.0.0.1',
    port: 0,
    serverId: targetRuntimeId,
    onEntityInput: (_from, message) => {
      received.push(message);
    },
  });
  const gossipRequests = (): number =>
    relay.store.debugEvents.filter(event => event.event === 'gossip_request' && event.from === sourceRuntimeId).length;
  const p2p = new RuntimeP2P({
    env,
    runtimeId: sourceRuntimeId,
    relayUrls: [`ws://127.0.0.1:${relay.server.port}`],
    onEntityInputs: (_from, envelope) => {
      received.push(envelope);
    },
    onGossipProfiles: (_from, profiles) => {
      profilesReceived.push(...profiles);
    },
  });
  try {
    p2p.setReady(true);
    p2p.connect();
    await waitFor(() => p2p.isConnected() && gossipRequests() > 0);
    const envelope = decodeRuntimeEntityInputsEnvelope({
      sourceRuntimeId,
      sourceRuntimeHeight: 57,
      sourceRuntimeTimestamp: 123,
      entityInputs: [
        {
          entityId: `0x${'31'.repeat(32)}`,
          runtimeId: targetRuntimeId,
          signerId: targetRuntimeId,
          entityTxs: [],
        },
      ],
    });
    expect(p2p.canDeliver(targetRuntimeId)).toBe(false);
    expect(p2p.enqueueEntityInputsDelivery(targetRuntimeId, envelope)).toMatchObject({
      outcome: 'deferred',
      code: 'P2P_RELAY_RECIPIENT_NOT_READY',
      retryable: true,
      fatal: false,
      terminal: false,
    });
    const previousRequests = gossipRequests();
    p2p.requestGossip(targetRuntimeId);
    await waitFor(() => gossipRequests() > previousRequests);
    expect(received).toEqual([]);
    expect(relay.store.debugEvents.some(event => event.msgType === 'entity_inputs')).toBe(false);
    expect(env.infrastructure?.operatorStatus).not.toBe('HALTED_REQUIRES_OPERATOR');
  } finally {
    await p2p.closeAndWait();
    relay.close();
  }
});

test('authenticated user-to-user relay delivers only the destination-bound signed envelope', async () => {
  const source = createEmptyEnv('relay-source-user', 1);
  const target = createEmptyEnv('relay-target-user', 1);
  source.runtimeId = deriveSignerAddressSync('relay-source-user', '1').toLowerCase();
  target.runtimeId = deriveSignerAddressSync('relay-target-user', '1').toLowerCase();
  const sourceKey = deriveEncryptionKeyPair('relay-source-user');
  const targetKey = deriveEncryptionKeyPair('relay-target-user');
  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'test-user-relay' });
  const url = `ws://127.0.0.1:${relay.server.port}/`;
  const received: RuntimeEntityInputsEnvelope[] = [];
  const errors: string[] = [];
  const recipient = new RuntimeWsClient({
    url,
    helloAudience: canonicalizeRuntimeWsAudience(url),
    runtimeId: target.runtimeId,
    signerId: '1',
    seed: 'relay-target-user',
    encryptionKeyPair: targetKey,
    onError: error => {
      errors.push(error.message);
    },
    onEntityInputs: (from, envelope, _at, sessionAuthenticated) => {
      expect(sessionAuthenticated).toBe(false);
      assertRuntimeEntityInputsEnvelopeSource(target, from, envelope);
      received.push(envelope);
    },
  });
  const sender = new RuntimeWsClient({
    url,
    helloAudience: canonicalizeRuntimeWsAudience(url),
    runtimeId: source.runtimeId,
    signerId: '1',
    seed: 'relay-source-user',
    encryptionKeyPair: sourceKey,
    getTargetEncryptionKey: runtimeId => (runtimeId === target.runtimeId ? targetKey.publicKey : null),
    signEnvelope: (to, envelope) => signRuntimeEntityInputsEnvelope(source, to, envelope),
    onError: error => {
      errors.push(error.message);
    },
  });
  try {
    await Promise.all([sender.connect(), recipient.connect()]);
    await waitFor(() => sender.isOpen() && recipient.isOpen());
    const envelope = decodeRuntimeEntityInputsEnvelope({
      sourceRuntimeId: source.runtimeId,
      sourceRuntimeHeight: 7,
      sourceRuntimeTimestamp: 123,
      entityInputs: [
        { entityId: `0x${'31'.repeat(32)}`, runtimeId: target.runtimeId, signerId: target.runtimeId, entityTxs: [] },
      ],
    });
    expect(sender.sendEntityInputsRaw(target.runtimeId, envelope)).toBe(true);
    await waitFor(() => received.length === 1);
    const delivered = received[0];
    if (!delivered) throw new Error('RELAY_ENVELOPE_NOT_DELIVERED');
    expect(delivered).toEqual(signRuntimeEntityInputsEnvelope(source, target.runtimeId, envelope));
    expect(() => assertRuntimeEntityInputsEnvelopeSource(source, source.runtimeId, delivered)).toThrow(
      'INBOUND_ENTITY_INPUTS_SOURCE_SIGNATURE_INVALID',
    );
    expect(errors).toEqual([]);
  } finally {
    await Promise.all([sender.closeAndWait(), recipient.closeAndWait()]);
    relay.close();
  }
});

test('heartbeat profile refresh does not re-fire readiness for an unchanged deliverable peer route', async () => {
  const sourceSeed = 'p2p-heartbeat-source';
  const targetSeed = 'p2p-heartbeat-target';
  const migratedSeed = 'p2p-heartbeat-migrated';
  const source = createEmptyEnv(sourceSeed, 1);
  const targetRuntimeId = deriveSignerAddressSync(targetSeed, '1').toLowerCase();
  const migratedRuntimeId = deriveSignerAddressSync(migratedSeed, '1').toLowerCase();
  source.runtimeId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  const entityId = deriveSingleSignerFixtureEntityId(targetSeed);
  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'heartbeat-readiness-test' });
  const p2p = new RuntimeP2P({
    env: source,
    runtimeId: source.runtimeId,
    relayUrls: [`ws://127.0.0.1:${relay.server.port}`],
    onEntityInputs: () => {},
    onGossipProfiles: () => {},
  });
  const changes: Array<{ runtimeId: string; ready: boolean }> = [];
  p2p.onDeliveryReadyChange((runtimeId, ready) => {
    changes.push({ runtimeId, ready });
  });
  try {
    p2p.connect();
    await waitFor(() => p2p.isConnected());
    const initial = certifySingleSignerProfileFixture(
      buildCryptographicProfileFixture({
        entityId,
        signingSeed: targetSeed,
        name: 'endpointless peer',
        isHub: false,
        runtimeId: targetRuntimeId,
        runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(targetSeed).publicKey),
        lastUpdated: 1_000,
      }),
      targetSeed,
    );
    await p2p.admitSharedProfiles([initial]);
    expect(changes).toEqual([{ runtimeId: targetRuntimeId, ready: true }]);

    const heartbeat = certifySingleSignerProfileFixture(
      buildCryptographicProfileFixture({
        entityId,
        signingSeed: targetSeed,
        name: 'endpointless peer',
        isHub: false,
        runtimeId: targetRuntimeId,
        runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(targetSeed).publicKey),
        lastUpdated: 2_000,
      }),
      targetSeed,
    );
    await p2p.admitSharedProfiles([heartbeat]);
    expect(changes).toEqual([{ runtimeId: targetRuntimeId, ready: true }]);

    const migrated = certifySingleSignerProfileFixture(
      buildCryptographicProfileFixture({
        entityId,
        signingSeed: targetSeed,
        name: 'endpointless peer',
        isHub: false,
        runtimeId: migratedRuntimeId,
        runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(migratedSeed).publicKey),
        lastUpdated: 3_000,
      }),
      targetSeed,
    );
    await p2p.admitSharedProfiles([migrated]);
    expect(changes).toEqual([
      { runtimeId: targetRuntimeId, ready: true },
      { runtimeId: migratedRuntimeId, ready: true },
    ]);
  } finally {
    await p2p.closeAndWait();
    relay.close();
  }
});

test('a restarted wallet finds the person who owes it an answer and sends its signed frame again', async () => {
  const sourceSeed = 'restart-unanswered-source';
  const targetSeed = 'restart-unanswered-target';
  const source = createEmptyEnv(sourceSeed, 1);
  source.runtimeId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  const targetRuntimeId = deriveSignerAddressSync(targetSeed, '1').toLowerCase();
  const profile = certifySingleSignerProfileFixture(
    buildCryptographicProfileFixture({
      entityId: deriveSingleSignerFixtureEntityId(targetSeed),
      signingSeed: targetSeed,
      name: 'person without a hub',
      isHub: false,
      runtimeId: targetRuntimeId,
      runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(targetSeed).publicKey),
    }),
    targetSeed,
  );
  const owner = createParty(source, '1');
  owner.replica.state.profile.name = 'restarted wallet';
  const { jurisdiction } = owner.replica.state.config;
  if (!jurisdiction) throw new Error('TEST_JURISDICTION_MISSING');
  installJurisdictions(source, jurisdiction);
  const peer = { ...owner, id: profile.entityId.toLowerCase() };
  putAccount(owner, peer, makeAccount(owner.id, peer.id, jurisdiction));
  // The frame left in the session that ended, so the restored outbox is empty and only the Account still holds it.
  expect(await local(source, owner, [{ type: 'extendCredit', data: {
    counterpartyEntityId: peer.id, tokenId: 1, amount: 200n,
  } }], START + 1)).toHaveLength(1);
  source.state.eReplicas.set(`${owner.id}:${owner.signer}`, owner.replica);
  source.pendingNetworkOutputs = [];
  source.gossip.setProfiles?.([profile]);
  source.runtimeMempool = { runtimeTxs: [], entityInputs: [] };

  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'restart-unanswered-test' });
  const relayUrl = `ws://127.0.0.1:${relay.server.port}/`;
  const person = new RuntimeWsClient({
    url: relayUrl,
    helloAudience: canonicalizeRuntimeWsAudience(relayUrl),
    runtimeId: targetRuntimeId,
    signerId: '1',
    seed: targetSeed,
    encryptionKeyPair: deriveEncryptionKeyPair(targetSeed),
  });
  try {
    await person.connect();
    await waitFor(() => person.isOpen());
    expect(person.sendGossipAnnounce(targetRuntimeId, { profiles: [profile], jurisdictions: [] })).toBe(true);
    await waitFor(() => relay.store.gossipProfiles.has(peer.id));
    const sender = startP2P(source, { relayUrls: [relayUrl], signerId: '1' });
    if (!sender) throw new Error('TEST_P2P_MISSING');
    const markers = () => (source.runtimeMempool?.entityInputs ?? []).flatMap(input => input.entityTxs ?? [])
      .flatMap(tx => tx.type === 'proposeAccountsNow' ? [tx.data.counterparties] : []);
    await waitFor(() => markers().length > 0);
    expect(markers()).toEqual([[peer.id]]);
    expect(sender.canDeliver(targetRuntimeId)).toBe(true);
  } finally {
    await Promise.all([stopP2PAndWait(source), person.closeAndWait()]);
    await closeInfraDb(source);
    relay.close();
  }
});

const profileRouteScenarios = ['await-bootstrap', 'live-outbox', 'restored-outbox', 'late-profile'] as const;

test.each(profileRouteScenarios)('a missing non-hub profile can be resolved after reload (%s)', async mode => {
  const sourceSeed = 'bootstrap-prefetch-source';
  const targetSeed = 'bootstrap-prefetch-target';
  const source = createEmptyEnv(sourceSeed, 1);
  const target = createEmptyEnv(targetSeed, 1);
  source.runtimeId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  target.runtimeId = deriveSignerAddressSync(targetSeed, '1').toLowerCase();
  const profile = certifySingleSignerProfileFixture(
    buildCryptographicProfileFixture({
      entityId: deriveSingleSignerFixtureEntityId(targetSeed),
      signingSeed: targetSeed,
      name: 'reloaded non-hub peer',
      isHub: false,
      runtimeId: target.runtimeId,
      runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(targetSeed).publicKey),
    }),
    targetSeed,
  );
  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'bootstrap-prefetch-test' });
  const relayUrl = `ws://127.0.0.1:${relay.server.port}/`;
  const targetSignerId = '1';
  const received: RuntimeEntityInputsEnvelope[] = [];
  const recipientClient = new RuntimeWsClient({
    url: relayUrl,
    helloAudience: canonicalizeRuntimeWsAudience(relayUrl),
    runtimeId: target.runtimeId,
    signerId: targetSignerId,
    seed: targetSeed,
    encryptionKeyPair: deriveEncryptionKeyPair(targetSeed),
    onEntityInputs: (_from, envelope) => { received.push(envelope); },
    onError: error => {
      throw error;
    },
  });
  const announce = async () => {
    expect(
      recipientClient.sendGossipAnnounce(target.runtimeId, {
        profiles: [profile],
        jurisdictions: [],
      }),
    ).toBe(true);
    await waitFor(() => relay.store.gossipProfiles.has(profile.entityId.toLowerCase()));
  };
  try {
    await recipientClient.connect();
    await waitFor(() => recipientClient.isOpen());
    if (mode !== 'late-profile') await announce();
    expect(source.gossip.getProfile(profile.entityId)).toBeUndefined();
    if (mode === 'restored-outbox' || mode === 'late-profile') {
      source.state.height = 1;
      source.state.timestamp = 1;
      source.pendingNetworkOutputs = [{
        entityId: profile.entityId, signerId: deriveSignerAddressSync(targetSeed, targetSignerId),
        runtimeId: target.runtimeId, entityTxs: [], sourceRuntimeFrame: { height: 1, timestamp: 1 },
      }];
    }
    const sender = startP2P(source, { relayUrls: [relayUrl], signerId: '1', gossipPollMs: 250 });
    if (!sender) throw new Error('TEST_P2P_MISSING');
    const fetches = mode === 'late-profile' ? spyOn(sender, 'ensureProfiles') : undefined;
    await waitFor(() => sender.isConnected());
    if (fetches) {
      startRuntimeLoop(source);
      await waitFor(() => fetches.mock.results.length > 0);
      expect(await fetches.mock.results[0]!.value).toBe(false);
      expect(source.pendingNetworkOutputs).toHaveLength(1);
      expect(received).toEqual([]);
      // The relay is pull-only. Only its existing directory reconciliation
      // observes this new non-hub profile after the original lookup finished.
      const requests = () => relay.store.debugEvents.filter(e => e.event === 'gossip_request' && e.from === source.runtimeId);
      const directoryReads = requests().filter(e => e.details?.set === 'hubs').length;
      const idReads = () => requests().filter(e => e.details?.idCount === 1).length;
      const before = idReads();
      await waitFor(() => requests().filter(e => e.details?.set === 'hubs').length >= directoryReads + 2);
      expect(idReads()).toBe(before);
      await announce();
      await waitFor(() => received.length === 1 && source.pendingNetworkOutputs?.length === 0);
      expect(idReads()).toBe(before + 1);
      expect(received[0]).toMatchObject({
        sourceRuntimeId: source.runtimeId, sourceRuntimeHeight: 1, sourceRuntimeTimestamp: 1,
        entityInputs: [{ entityId: profile.entityId, runtimeId: target.runtimeId }],
      });
      expect(source.state.height).toBe(1);
      expect(source.runtimeMempool).toMatchObject({ runtimeTxs: [], entityInputs: [] });
    }
    if (mode === 'await-bootstrap') {
      expect(await sender.bootstrapEntityRoutes([profile.entityId], 2000)).toBe(true);
    } else if (mode === 'live-outbox') {
      expect(sender.prepareEntityRoutes([profile.entityId], { prefetchMissing: true })).toBe(false);
    }
    await waitFor(() => source.gossip.getProfile(profile.entityId) !== undefined);
    expect(source.gossip.getProfile(profile.entityId)?.entityId.toLowerCase()).toBe(profile.entityId.toLowerCase());
    expect(sender.canDeliver(target.runtimeId)).toBe(true);
  } finally {
    await stopRuntimeLoopAndWait(source, 1_000);
    await Promise.all([stopP2PAndWait(source), recipientClient.closeAndWait()]);
    await closeInfraDb(source);
    relay.close();
  }
});

test('bootstrapEntityRoutes chunks 1001 missing peer ids within the relay 1000-id gossip request limit', async () => {
  const { decodeGossipProfileBatchRequest } = await import('../../../node/network/p2p/gossip/profile-batch');
  const sourceSeed = 'bootstrap-chunk-source';
  const source = createEmptyEnv(sourceSeed, 1);
  source.runtimeId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  const sender = new RuntimeP2P({
    env: source,
    runtimeId: source.runtimeId,
    relayUrls: [],
    onEntityInputs: () => {},
    onGossipProfiles: () => {},
  });
  const sentRequests: Array<{ ids?: string[] }> = [];
  const p2pInternals = sender as unknown as {
    clients: Array<{
      isOpen: () => boolean;
      sendGossipRequest: (_to: string, payload: { ids?: string[] }) => boolean;
      close: () => void;
      closeAndWait: () => Promise<void>;
    }>;
  };
  p2pInternals.clients = [
    {
      isOpen: () => true,
      sendGossipRequest: (_to, payload) => {
        const decoded = decodeGossipProfileBatchRequest(payload);
        sentRequests.push(decoded);
        return true;
      },
      close: () => {},
      closeAndWait: async () => {},
    },
  ];
  const ids = Array.from({ length: 1001 }, (_, index) => `0x${(index + 1).toString(16).padStart(64, '0')}`);
  try {
    expect(await sender.bootstrapEntityRoutes(ids, 80)).toBe(false);
    expect(sentRequests.length).toBeGreaterThanOrEqual(2);
    expect(sentRequests[0]?.ids).toHaveLength(1000);
    expect(sentRequests[1]?.ids).toHaveLength(1);
    for (const req of sentRequests) {
      expect(req.ids?.length ?? 0).toBeLessThanOrEqual(1000);
    }
  } finally {
    await sender.closeAndWait();
  }
});

test('relay sends peer_ready when an unavailable recipient connects and redelivers cleanly', async () => {
  const sourceSeed = 'relay-wakeup-source';
  const targetSeed = 'relay-wakeup-target';
  const source = createEmptyEnv(sourceSeed, 1);
  const target = createEmptyEnv(targetSeed, 1);
  source.runtimeId = deriveSignerAddressSync(sourceSeed, '1').toLowerCase();
  target.runtimeId = deriveSignerAddressSync(targetSeed, '1').toLowerCase();
  const sourceKey = deriveEncryptionKeyPair(sourceSeed);
  const targetKey = deriveEncryptionKeyPair(targetSeed);
  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'relay-wakeup-test' });
  const url = `ws://127.0.0.1:${relay.server.port}/`;
  const received: RuntimeEntityInputsEnvelope[] = [];
  const readiness: boolean[] = [];
  const errorCodes: (string | undefined)[] = [];

  const recipient = new RuntimeWsClient({
    url,
    helloAudience: canonicalizeRuntimeWsAudience(url),
    runtimeId: target.runtimeId,
    signerId: '1',
    seed: targetSeed,
    encryptionKeyPair: targetKey,
    onEntityInputs: (from, envelope) => {
      assertRuntimeEntityInputsEnvelopeSource(target, from, envelope);
      received.push(envelope);
    },
  });
  const sender = new RuntimeWsClient({
    url,
    helloAudience: canonicalizeRuntimeWsAudience(url),
    runtimeId: source.runtimeId,
    signerId: '1',
    seed: sourceSeed,
    encryptionKeyPair: sourceKey,
    getTargetEncryptionKey: runtimeId => (runtimeId === target.runtimeId ? targetKey.publicKey : null),
    signEnvelope: (to, envelope) => signRuntimeEntityInputsEnvelope(source, to, envelope),
    onPeerDeliveryReady: (peerId, ready) => {
      if (peerId === target.runtimeId) readiness.push(ready);
    },
    onError: error => { errorCodes.push(getErrorCode(error)); },
  });
  const envelope = decodeRuntimeEntityInputsEnvelope({
    sourceRuntimeId: source.runtimeId,
    sourceRuntimeHeight: 9,
    sourceRuntimeTimestamp: 456,
    entityInputs: [
      { entityId: `0x${'41'.repeat(32)}`, runtimeId: target.runtimeId, signerId: target.runtimeId, entityTxs: [] },
    ],
  });
  try {
    await sender.connect();
    await waitFor(() => sender.isOpen());
    expect(sender.sendEntityInputsRaw(target.runtimeId, envelope)).toBe(true);
    await waitFor(() => readiness.includes(false));

    // Recipient connects for the first time / reconnects: relay pushes peer_ready to sender.
    await recipient.connect();
    await waitFor(() => recipient.isOpen() && readiness.includes(true));
    expect(sender.sendEntityInputsRaw(target.runtimeId, envelope)).toBe(true);
    await waitFor(() => received.length === 1);
    expect(readiness).toEqual([false, true]);
    // A closed wallet is not a faulty one: only this code keeps the sender running.
    expect(errorCodes).toEqual(['P2P_RECIPIENT_OFFLINE']);
  } finally {
    await Promise.all([sender.closeAndWait(), recipient.closeAndWait()]);
    relay.close();
  }
});
