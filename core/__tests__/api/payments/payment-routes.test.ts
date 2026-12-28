import { expect, test } from 'bun:test';
import { createDefaultDelta } from '../../../account/state/delta';
import { floorProfileCapacity } from '../../../entity/profile/profile-descriptor';
import { decodeRuntimeAdapterBrowserMessage } from '../../../node/api/runtime-adapter/codec';
import { findPaymentRoutes } from '../../../node/api/runtime-adapter/read/payment-routes';
import { startStandaloneRelayServer } from '../../../node/network/relay/standalone-server';
import { storeVerifiedGossipProfile } from '../../../node/network/relay/store';
import { serializeTaggedJson } from '../../../protocol/serialization';
import { createEmptyEnv, startP2P, stopP2PAndWait } from '../../../runtime';
import { createGossipLayer } from '../../../runtime/envelope/gossip/layer';
import {
  buildCryptographicProfileFixture,
  certifySingleSignerProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';
import { makeAccount, putTestAccountDelta } from '../../helpers/cross-j';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';

const payer = 'payment-discovery-payer';
const payee = 'payment-discovery-payee';
const hub = 'payment-discovery-hub';
const hubId = deriveSingleSignerFixtureEntityId(hub);
const query = {
  sourceEntityId: deriveSingleSignerFixtureEntityId(payer),
  targetEntityId: deriveSingleSignerFixtureEntityId(payee),
  tokenId: 7,
  amount: '2000',
};
const path = [query.sourceEntityId, hubId, query.targetEntityId];

const signedProfile = (seed: string, capacity = 100_000n, lastUpdated = 1, tokenId = 7) => {
  const isHub = seed === hub;
  return certifySingleSignerProfileFixture(buildCryptographicProfileFixture({
    entityId: deriveSingleSignerFixtureEntityId(seed),
    signingSeed: seed,
    name: seed,
    isHub,
    lastUpdated,
    publicAccounts: isHub ? [] : [hubId],
    accounts: isHub ? [] : [{
      counterpartyId: hubId,
      domain: { chainId: 31337, depositoryAddress: `0x${'1'.repeat(40)}` },
      tokenCapacities: { [tokenId]: { inCapacity: capacity, outCapacity: capacity } },
    }],
  }), seed);
};

test('payment discovery has an exact wire vocabulary', () => {
  const decode = (discovery: unknown) => decodeRuntimeAdapterBrowserMessage(serializeTaggedJson({
    v: 1, id: 'quote', op: 'read', path: 'payment-routes', query: { ...query, discovery },
  }));
  for (const discovery of ['local', 'relay']) expect(decode(discovery)).toMatchObject({ query: { ...query, discovery } });
  for (const invalid of ['auto', 'LOCAL', false, null]) {
    expect(() => decode(invalid)).toThrow('RADAPTER_REQUEST_QUERY_DISCOVERY_INVALID');
  }
});

test('local quotes work offline and respect the payer Account even when published capacity is higher', async () => {
  const fixture = createEntityProposalFixture(payer, 1n, ['1']);
  const { env, replica, signerId } = fixture.createValidator('1');
  env.gossip = createGossipLayer();
  for (const seed of [payer, hub, payee]) env.gossip.announce(signedProfile(seed));
  const local = { ...query, discovery: 'local' } as const;
  expect((await findPaymentRoutes(env, local)).routes[0]?.path).toEqual(path);
  await expect(findPaymentRoutes(env, { ...query, discovery: 'relay' })).rejects.toThrow('relay is unavailable');
  await expect(findPaymentRoutes(env, query)).rejects.toThrow('profiles are unavailable');
  env.state.eReplicas.set(`${fixture.entityId}:${signerId}`, replica);
  await expect(findPaymentRoutes(env, local)).rejects.toThrow('no payment route');
  expect((await findPaymentRoutes(env, { ...local, fundingAccountId: hubId })).routes[0]?.path).toEqual(path);
  await expect(findPaymentRoutes(env, local)).rejects.toThrow('no payment route');
});

const walletWithBalance = (balance: bigint) => {
  const published = floorProfileCapacity(balance);
  const fixture = createEntityProposalFixture(payer, 1n, ['1']);
  const { env, replica, signerId } = fixture.createValidator('1');
  const account = makeAccount(fixture.entityId, hubId);
  const payerIsLeft = account.state.leftEntity === fixture.entityId;
  putTestAccountDelta(account, {
    ...createDefaultDelta(query.tokenId), collateral: balance, ondelta: payerIsLeft ? balance : 0n,
  });
  replica.state.accounts = replica.state.accounts.updated(hubId, account);
  env.state.eReplicas.set(`${fixture.entityId}:${signerId}`, replica);
  env.gossip = createGossipLayer();
  env.gossip.announce(signedProfile(payer, published));
  for (const seed of [hub, payee]) env.gossip.announce(signedProfile(seed, balance * 10n));

  const quote = async (amount: bigint, funding = {}) => (await findPaymentRoutes(env, {
    ...query, amount: String(amount), discovery: 'local', ...funding,
  })).routes[0];
  return { env, replica, published, quote };
};

test('local first-hop capacity can spend an advertised token rounded down to zero', async () => {
  const { published, quote } = walletWithBalance(999n);
  expect(published).toBe(0n);
  expect((await quote(500n))?.path).toEqual(path);
  await expect(quote(1_000n)).rejects.toThrow('no payment route');
});

test('a local payer with a live balance can use the first hop from a peer token row', async () => {
  const { env, quote } = walletWithBalance(10_000n);
  const peer = certifySingleSignerProfileFixture(buildCryptographicProfileFixture({
    entityId: hubId, signingSeed: hub, name: hub, isHub: true, lastUpdated: 1,
    publicAccounts: [query.sourceEntityId],
    accounts: [{
      counterpartyId: query.sourceEntityId,
      domain: { chainId: 31337, depositoryAddress: `0x${'1'.repeat(40)}` },
      tokenCapacities: { 7: { inCapacity: 100_000n, outCapacity: 100_000n } },
    }],
  }), hub);
  const other = signedProfile(payer, 100_000n, 1, 8);
  for (const rows of [[peer, other], [other, peer]]) {
    env.gossip = createGossipLayer();
    for (const profile of rows) env.gossip.announce(profile);
    env.gossip.announce(signedProfile(payee));
    expect((await quote(2_000n))?.path).toEqual(path);
    await expect(quote(10_001n)).rejects.toThrow('no payment route');
  }
});

test('a hub row for another token cannot be bypassed by a customer mirror in either order', async () => {
  const env = createEmptyEnv('direct-profile-precedence');
  const other = certifySingleSignerProfileFixture(buildCryptographicProfileFixture({
    entityId: hubId, signingSeed: hub, name: hub, isHub: true, lastUpdated: 1,
    publicAccounts: [query.targetEntityId],
    accounts: [{
      counterpartyId: query.targetEntityId,
      domain: { chainId: 31337, depositoryAddress: `0x${'1'.repeat(40)}` },
      tokenCapacities: { 8: { inCapacity: 100_000n, outCapacity: 100_000n } },
    }],
  }), hub);
  const recipient = signedProfile(payee);
  for (const rows of [[other, recipient], [recipient, other]]) {
    env.gossip = createGossipLayer();
    env.gossip.announce(signedProfile(payer));
    for (const profile of rows) env.gossip.announce(profile);
    await expect(findPaymentRoutes(env, { ...query, discovery: 'local' })).rejects.toThrow('no payment route');
  }
});

test('a wallet pays its whole balance although it publishes only two digits of it', async () => {
  const balance = 267_605_690n;
  const { env, replica, published, quote } = walletWithBalance(balance);
  expect(published).toBe(260_000_000n);
  // The Pay screen reads the fee of the whole balance first and takes it off the amount.
  const fee = BigInt((await quote(balance, { fundingAccountId: hubId }))?.totalFee ?? 0);
  expect(fee).toBeGreaterThan(0n);
  const whole = await quote(balance - fee);
  expect(whole?.path).toEqual(path);
  expect(BigInt(whole?.senderAmount ?? 0)).toBeLessThanOrEqual(balance);
  await expect(quote(balance)).rejects.toThrow('no payment route');

  // A wallet starts with "My relay". That search sees only the rounded number and still has to name the payee.
  env.gossip = createGossipLayer();
  env.gossip.announce(signedProfile(payer, published));
  env.gossip.announce(signedProfile(hub, balance * 10n));
  replica.state.profile.name = payer;
  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'payment-whole-balance-test' });
  try {
    for (const seed of [hub, payee]) {
      expect(storeVerifiedGossipProfile(relay.store, signedProfile(seed, balance * 10n))).toBe(true);
    }
    startP2P(env, { relayUrls: [`ws://127.0.0.1:${relay.server.port}/`], signerId: '1', gossipPollMs: 60_000 });
    const asked = () => relay.store.debugEvents.some(event => event.event === 'gossip_request');
    for (let attempt = 0; attempt < 400 && !asked(); attempt += 1) await Bun.sleep(5);
    expect((await quote(balance - fee, { discovery: 'relay' }))?.path).toEqual(path);
  } finally {
    await stopP2PAndWait(env);
    relay.close();
  }
});

test('self-payment searches the wallet graph even when relay discovery is selected', async () => {
  const env = createEmptyEnv('payment-cycle-reader', 1);
  env.gossip = createGossipLayer();
  // An empty graph is a route miss, not a retryable relay outage.
  const cycle = { ...query, targetEntityId: query.sourceEntityId, discovery: 'relay' } as const;
  await expect(findPaymentRoutes(env, cycle)).rejects.toThrow('no payment route');
  await expect(findPaymentRoutes(env, { ...query, discovery: 'relay' })).rejects.toThrow('relay is unavailable');
});

test('only explicit relay discovery names the payment before a separate directory refresh', async () => {
  const env = createEmptyEnv('payment-discovery-reader', 1);
  env.gossip = createGossipLayer();
  const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'payment-discovery-test' });
  const requests = () => relay.store.debugEvents.filter(event => event.event === 'gossip_request');
  try {
    const peer = startP2P(env, {
      relayUrls: [`ws://127.0.0.1:${relay.server.port}/`], signerId: '1', gossipPollMs: 60_000,
    });
    if (!peer) throw new Error('TEST_PAYMENT_P2P_MISSING');
    for (let attempt = 0; attempt < 400 && requests().length === 0; attempt += 1) await Bun.sleep(5);
    expect(requests().length).toBeGreaterThan(0);
    const source = signedProfile(payer);
    await peer.admitSharedProfiles([source]);
    for (const profile of [source, signedProfile(hub), signedProfile(payee)]) {
      expect(storeVerifiedGossipProfile(relay.store, profile)).toBe(true);
    }
    const local = () => findPaymentRoutes(env, { ...query, discovery: 'local' });
    const viaRelay = () => findPaymentRoutes(env, { ...query, discovery: 'relay' });
    const initial = requests().length;
    await expect(local()).rejects.toThrow('no payment route');
    expect((await viaRelay()).routes[0]?.path).toEqual(path);
    expect(requests().slice(initial)).toMatchObject([{
      details: {
        idCount: 0, returnedProfiles: 2,
        routeTo: { source: query.sourceEntityId, target: query.targetEntityId },
      },
    }]);

    // The warm graph still quotes until the explicit relay read receives a newer signed profile.
    expect(storeVerifiedGossipProfile(relay.store, signedProfile(payee, 1_000n, 2))).toBe(true);
    expect((await local()).routes[0]?.path).toEqual(path);
    await expect(viaRelay()).rejects.toThrow('no payment route');
    await expect(local()).rejects.toThrow('no payment route');
    expect(storeVerifiedGossipProfile(relay.store, signedProfile(payee, 100_000n, 3))).toBe(true);
    expect(await peer.refreshProfileDirectory()).toBe(true);
    expect(requests().length).toBe(initial + 3);
    expect(requests().at(-1)?.details).toMatchObject({
      set: 'default', limit: 256, idCount: 0, routeTo: null, returnedProfiles: 3,
    });
    expect((await local()).routes[0]?.path).toEqual(path);
    const burst = Array.from({ length: 17 }, () => peer.refreshProfileDirectory());
    expect(await Promise.all(burst)).toEqual([...Array(16).fill(true), false]);
    const interrupted = peer.refreshProfileDirectory();
    await stopP2PAndWait(env);
    expect(await interrupted).toBe(false);
    expect(await peer.refreshProfileDirectory()).toBe(false);
    expect((await local()).routes[0]?.path).toEqual(path);
  } finally {
    await stopP2PAndWait(env);
    relay.close();
  }
});
