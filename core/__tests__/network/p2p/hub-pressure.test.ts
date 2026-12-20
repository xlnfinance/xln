import { expect, test } from 'bun:test';
import { createEmptyEnv } from '../../../runtime';
import { LIMITS } from '../../../config/constants';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { deriveEncryptionKeyPair } from '../../../protocol/crypto/p2p-crypto';
import { hasHubAccount, hubUnderPressure } from '../../../runtime/admit/hub-pressure';
import { createDirectRuntimeWsRoute } from '../../../node/network/p2p/direct-runtime-bun';
import { createDirectAdmission } from '../../../node/network/p2p/direct-admission';
import { RuntimeWsClient } from '../../../node/network/p2p/ws-client';
import { directRuntimeWsAudience } from '../../../node/network/p2p/ws-protocol';
import { addReplica, makeJurisdiction, makeState } from '../../helpers/cross-j';
import {
  buildCryptographicProfileFixture, certifySingleSignerProfileFixture, deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';

const hubSeed = 'hub-admission';
const peerSeed = 'returning-user';

test('live ingress counts J-fenced work, holds through a partial drain and isolates hubs', () => {
  const env = createEmptyEnv(hubSeed, 1);
  const inputs = env.runtimeMempool.entityInputs;
  const max = LIMITS.MAX_RUNTIME_MEMPOOL_ENTITY_INPUTS;
  inputs.length = max * 0.8 - 1;
  expect(hubUnderPressure(env)).toBe(false);
  env.infrastructure!.fencedInboundEntityInputs = { count: 1, entries: [] };
  expect(hubUnderPressure(env)).toBe(true);
  delete env.infrastructure!.fencedInboundEntityInputs;
  inputs.length = max / 2 + 1;
  expect(hubUnderPressure(env)).toBe(true);
  expect(hubUnderPressure(createEmptyEnv('another-hub', 1))).toBe(false);
  inputs.length--;
  expect(hubUnderPressure(env)).toBe(false);
  env.pendingNetworkOutputs = [];
  env.pendingNetworkOutputs.length = LIMITS.MAX_PENDING_NETWORK_OUTPUTS;
  expect(hubUnderPressure(env)).toBe(true);
  env.pendingNetworkOutputs.length = 0;
  expect(hubUnderPressure(env)).toBe(false);
});

const returningUser = () => {
  const env = createEmptyEnv(hubSeed, 1);
  const entityId = deriveSingleSignerFixtureEntityId(peerSeed);
  const profile = certifySingleSignerProfileFixture(
    buildCryptographicProfileFixture({ entityId, signingSeed: peerSeed, name: 'Returning user' }), peerSeed);
  const { runtimeId, runtimeEncPubKey, lastUpdated } = profile;
  env.gossip.setProfiles!([profile]);
  const routes = new Map([[entityId, { runtimeId, runtimeSignerId: runtimeId, runtimeEncPubKey, lastUpdated }]]);
  env.infrastructure!.verifiedProfileRoutes = routes;
  expect(hasHubAccount(env, runtimeId)).toBe(false);
  const id = deriveSingleSignerFixtureEntityId(hubSeed);
  const signer = env.runtimeId!;
  addReplica(env, makeState(id, signer, makeJurisdiction('Testnet', 31_337, 'dd', 'ee'), entityId), signer);
  expect(hasHubAccount(env, runtimeId)).toBe(true);
  routes.get(entityId)!.runtimeId = signer;
  expect(hasHubAccount(env, runtimeId)).toBe(false);
  routes.get(entityId)!.runtimeId = runtimeId;
  return env;
};

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
  expect(done()).toBe(true);
};

test('a busy hub admits an authenticated returning user before reopening to new users', async () => {
  const env = returningUser();
  const runtimeId = env.runtimeId!;
  const route = createDirectRuntimeWsRoute({
    runtimeId, runtimeSeed: hubSeed,
    hub: { underPressure: () => hubUnderPressure(env), hasAccount: id => hasHubAccount(env, id) },
    onEntityInputs: () => { throw new Error('Unexpected input'); },
  });
  route.setReady(true);
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, ref) {
      const result = route.maybeUpgrade(request, ref);
      return result.handled ? result.response : new Response('No route', { status: 404 });
    },
    websocket: route.websocket,
  });
  const client = (seed: string) => new RuntimeWsClient({
    url: `ws://127.0.0.1:${server.port}/ws`, seed, signerId: '1',
    runtimeId: deriveSignerAddressSync(seed, '1').toLowerCase(),
    helloAudience: directRuntimeWsAudience(runtimeId),
    encryptionKeyPair: deriveEncryptionKeyPair(seed),
  });
  const existing = client(peerSeed);
  const newcomer = client('new-user');
  try {
    env.runtimeMempool.entityInputs.length = LIMITS.MAX_RUNTIME_MEMPOOL_ENTITY_INPUTS;
    await existing.connect();
    await until(() => existing.canDeliver());
    await newcomer.connect();
    await until(() => !newcomer.isConnecting());
    expect(newcomer.isOpen()).toBe(false);
    expect(existing.canDeliver()).toBe(true);
    expect(route.getSessionState()).toHaveLength(1);
    env.runtimeMempool.entityInputs.length = 0;
    expect(newcomer.retryInitialConnect()).toBe(true);
    await until(() => newcomer.canDeliver());
    expect(route.getSessionState()).toHaveLength(2);
  } finally {
    await Promise.all([existing.closeAndWait(), newcomer.closeAndWait()]);
    await server.stop(true);
  }
});

test('handshakes and unknown peers cannot spend the account frame reserve', () => {
  const bytes = 256 * 1024 * 1024;
  const admit = createDirectAdmission(bytes, peer => peer === 'existing');
  const shared = admit('other', bytes);
  expect(shared).toBeTruthy();
  expect(admit('other', 1)).toBeNull();
  const reserved = admit('existing', 1024);
  expect(reserved).toBeTruthy();
  const hello = admit(null, 1024);
  expect(hello).toBeTruthy();
  expect(hello).not.toBe(reserved);
  reserved!.release(1024);
  hello!.release(1024);
  shared!.release(bytes);
});
