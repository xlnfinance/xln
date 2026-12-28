import { expect, test } from 'bun:test';
import { createEmptyEnv, handleInboundP2PEntityInputs, processRuntime, setRuntimeDeliveryReady } from '../../../runtime';
import { LIMITS } from '../../../config/constants';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { deriveEncryptionKeyPair } from '../../../protocol/crypto/p2p-crypto';
import { isRuntimeMempoolCapacityError } from '../../../runtime/mempool/input-queue';
import { createHubAdmission } from '../../../runtime/admit/hub-pressure';
import { createDirectRuntimeWsRoute } from '../../../node/network/p2p/direct-runtime-bun';
import { createDirectAdmission } from '../../../node/network/p2p/direct-admission';
import { RuntimeWsClient } from '../../../node/network/p2p/ws-client';
import { decodeRuntimeEntityInputsEnvelope } from '../../../node/network/p2p/auth/entity-input-envelope';
import { deserializeWsMessage, directRuntimeWsAudience } from '../../../node/network/p2p/ws-protocol';
import { addReplica, makeJurisdiction, makeState } from '../../helpers/cross-j';
import {
  buildCryptographicProfileFixture, certifySingleSignerProfileFixture, deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';

const hubSeed = 'hub-admission';
const peerSeed = 'returning-user';

test('live ingress counts J-fenced work, holds through a partial drain and isolates hubs', () => {
  const env = createEmptyEnv(hubSeed, 1);
  const { underPressure } = createHubAdmission(env);
  const inputs = env.runtimeMempool.entityInputs;
  const max = LIMITS.MAX_RUNTIME_MEMPOOL_ENTITY_INPUTS;
  inputs.length = max * 0.8 - 1;
  expect(underPressure()).toBe(false);
  env.infrastructure!.fencedInboundEntityInputs = { count: 1, entries: [] };
  expect(underPressure()).toBe(true);
  delete env.infrastructure!.fencedInboundEntityInputs;
  inputs.length = max / 2 + 1;
  expect(underPressure()).toBe(true);
  expect(createHubAdmission(createEmptyEnv('another-hub', 1)).underPressure()).toBe(false);
  inputs.length--;
  expect(underPressure()).toBe(false);
  env.pendingNetworkOutputs = [];
  env.pendingNetworkOutputs.length = LIMITS.MAX_PENDING_NETWORK_OUTPUTS;
  expect(underPressure()).toBe(true);
  env.pendingNetworkOutputs.length = 0;
  expect(underPressure()).toBe(false);
});

const returningUser = () => {
  const env = createEmptyEnv(hubSeed, 1);
  const { hasAccount } = createHubAdmission(env);
  const entityId = deriveSingleSignerFixtureEntityId(peerSeed);
  const profile = certifySingleSignerProfileFixture(
    buildCryptographicProfileFixture({ entityId, signingSeed: peerSeed, name: 'Returning user' }), peerSeed);
  const { runtimeId, runtimeEncPubKey, lastUpdated } = profile;
  env.gossip.setProfiles!([profile]);
  const routes = new Map([[entityId, { runtimeId, runtimeSignerId: runtimeId, runtimeEncPubKey, lastUpdated }]]);
  env.infrastructure!.verifiedProfileRoutes = routes;
  expect(hasAccount(runtimeId)).toBe(false);
  const id = deriveSingleSignerFixtureEntityId(hubSeed);
  const signer = env.runtimeId!;
  addReplica(env, makeState(id, signer, makeJurisdiction('Testnet', 31_337, 'dd', 'ee'), entityId), signer);
  expect(hasAccount(runtimeId)).toBe(true);
  routes.get(entityId)!.runtimeId = signer;
  expect(hasAccount(runtimeId)).toBe(false);
  routes.get(entityId)!.runtimeId = runtimeId;
  return env;
};

const BYTES = 256 * 1024 * 1024;

test('large peer inputs stop at the byte limit far below the count limit and pass again after the frame', async () => {
  for (const fenced of [false, true]) {
    const env = returningUser();
    env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: false } };
    const { underPressure } = createHubAdmission(env);
    const peer = deriveSignerAddressSync(peerSeed, '1').toLowerCase();
    const send = (height: number, wireBytes?: number): unknown => {
      try {
        return handleInboundP2PEntityInputs(env, peer, decodeRuntimeEntityInputsEnvelope({
          sourceRuntimeId: peer, sourceRuntimeHeight: height, sourceRuntimeTimestamp: height,
          entityInputs: [{
            entityId: deriveSingleSignerFixtureEntityId(hubSeed), runtimeId: env.runtimeId, signerId: env.runtimeId, entityTxs: [],
          }],
        }), undefined, { envelopeSourceVerified: true, entityInputsValidated: true, ...(wireBytes === undefined ? {} : { wireBytes }) }).kind;
      } catch (error) {
        return isRuntimeMempoolCapacityError(error) ? 'full' : error;
      }
    };
    if (fenced) setRuntimeDeliveryReady(env, false);
    // One input above the limit enters when nothing waits, and then nothing else does.
    expect(send(1, BYTES + 1_000_000)).toBe('queued');
    expect(send(2, 1)).toBe('full');
    expect(underPressure()).toBe(true);
    if (fenced) setRuntimeDeliveryReady(env, true);
    expect(send(2, 1)).toBe('full');
    const running = processRuntime(env);
    // The frame took the input out of the queue, and still holds it.
    for (let turn = 0; turn < 1_000 && !env.infrastructure!.inFlightEntityInputs; turn++) await Promise.resolve();
    expect(env.infrastructure!.inFlightEntityInputs).toBe(1);
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    expect(send(2, 1)).toBe('full');
    await running;
    expect(env.infrastructure!.peerInputBytes).toBe(0);
    expect(underPressure()).toBe(false);
    expect(send(2, BYTES / 2)).toBe('queued');
    expect(send(3, BYTES / 4)).toBe('queued');
    expect(send(4, BYTES / 2)).toBe('full');
    expect(env.runtimeMempool.entityInputs).toHaveLength(2);
    // An input that came without its wire size is measured.
    const before = env.infrastructure!.peerInputBytes!;
    expect(send(5)).toBe('queued');
    expect(env.infrastructure!.peerInputBytes! - before).toBeGreaterThan(100);
  }
});

test('large input that waits for a silent network does not block an open network', async () => {
  const env = returningUser();
  env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: false } };
  const peer = deriveSignerAddressSync(peerSeed, '1').toLowerCase();
  const open = deriveSingleSignerFixtureEntityId(hubSeed);
  const quiet = deriveSingleSignerFixtureEntityId('quiet-network');
  addReplica(env, makeState(quiet, env.runtimeId!, makeJurisdiction('Quiet', 31_338, 'cc', 'bb')), env.runtimeId!);
  const send = (entityId: string, wireBytes: number): string => {
    try {
      return handleInboundP2PEntityInputs(env, peer, decodeRuntimeEntityInputsEnvelope({
        sourceRuntimeId: peer, sourceRuntimeHeight: 1, sourceRuntimeTimestamp: 1,
        entityInputs: [{ entityId, runtimeId: env.runtimeId, signerId: env.runtimeId, entityTxs: [] }],
      }), undefined, { envelopeSourceVerified: true, entityInputsValidated: true, wireBytes }).kind;
    } catch (error) {
      if (!isRuntimeMempoolCapacityError(error)) throw error;
      return 'full';
    }
  };
  setRuntimeDeliveryReady(env, true, new Set(['Quiet']));
  expect(send(quiet, BYTES - 1)).toBe('queued');
  expect(send(quiet, 2)).toBe('full');
  expect(send(open, BYTES / 2)).toBe('queued');
  await processRuntime(env);
  expect(send(open, BYTES - 1)).toBe('queued');
  expect(send(open, 2)).toBe('full');
  await processRuntime(env);
  expect(send(quiet, 2)).toBe('full');
  // The opened network moves its bytes to the queue, and its frame frees them.
  setRuntimeDeliveryReady(env, true);
  expect(send(open, 2)).toBe('full');
  await processRuntime(env);
  expect(env.runtimeMempool.entityInputs).toHaveLength(0);
  expect(send(open, BYTES)).toBe('queued');
});

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
  expect(done()).toBe(true);
};

const openHub = () => {
  const env = returningUser();
  const runtimeId = env.runtimeId!;
  const received: number[] = [];
  const sizes: (number | undefined)[] = [];
  const resume = Promise.withResolvers<void>();
  let queued = 0;
  const route = createDirectRuntimeWsRoute({
    runtimeId, runtimeSeed: hubSeed,
    hub: createHubAdmission(env),
    onEntityInputs: async (_from, envelope, _timestamp, _authenticated, wireBytes) => {
      sizes.push(wireBytes);
      received.push(envelope.sourceRuntimeHeight);
      await resume.promise;
    },
  });
  route.setReady(true);
  const server = Bun.serve<{ type: 'direct-runtime' }>({
    hostname: '127.0.0.1', port: 0,
    fetch(request, ref) {
      const result = route.maybeUpgrade(request, ref);
      return result.handled ? result.response : new Response('No route', { status: 404 });
    },
    websocket: {
      ...route.websocket,
      message(ws, raw) {
        const work = route.websocket.message(ws, raw);
        if (deserializeWsMessage(raw).type === 'entity_inputs' && ++queued === 2) ws.close(1013, 'hub-busy');
        return work;
      },
    },
  });
  const client = (seed: string) => new RuntimeWsClient({
    url: `ws://127.0.0.1:${server.port}/ws`, seed, signerId: '1',
    runtimeId: deriveSignerAddressSync(seed, '1').toLowerCase(),
    helloAudience: directRuntimeWsAudience(runtimeId),
    encryptionKeyPair: deriveEncryptionKeyPair(seed),
    getTargetEncryptionKey: () => deriveEncryptionKeyPair(hubSeed).publicKey,
  });
  return { env, runtimeId, route, client, received, sizes, resume, server };
};

test('a busy hub admits an authenticated returning user before reopening to new users', async () => {
  const { env, route, client, server } = openHub();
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

test('1013 close drains both authenticated frames in order while the first handler waits', async () => {
  const { runtimeId, route, client, received, sizes, resume, server } = openHub();
  const existing = client(peerSeed);
  const serverKeysZeroed: Uint8Array[] = [];
  const origFill = Uint8Array.prototype.fill;
  Uint8Array.prototype.fill = function (this: Uint8Array, value: number, start?: number, end?: number) {
    const stack = new Error().stack ?? '';
    if (
      this.length === 32
      && value === 0
      && start === undefined
      && end === undefined
      && stack.includes('direct-runtime-bun.ts')
      && stack.includes('clearSessionKeys')
    ) {
      serverKeysZeroed.push(this);
    }
    return origFill.call(this, value, start, end);
  };
  try {
    await existing.connect();
    await until(() => existing.canDeliver());
    for (const height of [1, 2]) {
      const envelope = decodeRuntimeEntityInputsEnvelope({
        sourceRuntimeId: deriveSignerAddressSync(peerSeed, '1').toLowerCase(),
        sourceRuntimeHeight: height, sourceRuntimeTimestamp: height,
        entityInputs: [{ entityId: deriveSingleSignerFixtureEntityId(hubSeed), runtimeId, signerId: runtimeId, entityTxs: [] }],
      });
      expect(existing.sendEntityInputsRaw(runtimeId, envelope)).toBe(true);
    }
    await until(() => route.getSessionState().length === 0);
    // Server session keys must stay live (keysPendingClear) while frame #1 waits and frame #2 is queued.
    expect(serverKeysZeroed).toHaveLength(0);
    expect(received).toEqual([1]);
    resume.resolve();
    await until(() => received.length === 2);
    expect(received).toEqual([1, 2]);
    expect(sizes.every(size => size !== undefined && size > 100)).toBe(true);
    // Once the inbound drain completes, both server direction keys (c2s, s2c) are zeroed in place.
    await until(() => serverKeysZeroed.length === 2);
    expect(serverKeysZeroed.every(buf => buf.every(byte => byte === 0))).toBe(true);
  } finally {
    Uint8Array.prototype.fill = origFill;
    resume.resolve();
    await existing.closeAndWait();
    await server.stop(true);
  }
});

test('every failed dial is reported, so a wallet keeps dialling a hub that is away', async () => {
  // Accepts a call and drops it before the greeting, like a hub that is not up yet.
  const away = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('away', { status: 503 }) });
  let failed = 0;
  const wallet = new RuntimeWsClient({
    url: `ws://127.0.0.1:${away.port}/ws`, seed: peerSeed, signerId: '1',
    runtimeId: deriveSignerAddressSync(peerSeed, '1').toLowerCase(),
    helloAudience: directRuntimeWsAudience(deriveSignerAddressSync(hubSeed, '1').toLowerCase()),
    encryptionKeyPair: deriveEncryptionKeyPair(peerSeed),
    getTargetEncryptionKey: () => deriveEncryptionKeyPair(hubSeed).publicKey,
    onInitialConnectClosed: () => { failed += 1; },
  });
  try {
    await wallet.connect();
    for (let dial = 1; dial <= 4; dial += 1) {
      await until(() => failed === dial);
      if (dial < 4) expect(wallet.retryInitialConnect()).toBe(true);
    }
  } finally {
    await wallet.closeAndWait();
    await away.stop(true);
  }
});
