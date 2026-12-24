import { describe, expect, test } from 'bun:test';
import { installJurisdictions, makeAccount, putTestAccountDelta } from '../../helpers/cross-j';
import { createParty, local, START } from '../../helpers/consensus/entity-net';
import { dispatchEntityOutputs, hasDeliverableCommittedOutputs } from '../../../runtime/delivery/dispatch';
import { flushCommittedNetworkOutputs } from '../../../runtime/frame/dispatch';
import { notifyRuntimeStateChanged } from '../../../runtime/frame/notifications';
import { createRuntimeRoutingApi } from '../../../runtime/loop/loop-routing';
import { buildLocalEntityProfile } from '../../../node/network/p2p/gossip/helper';
import { computeEntityProfileHash } from '../../../entity/profile/profile-descriptor';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';

import {
  closeInfraDb,
  createEmptyEnv,
  registerRuntimeFrameCommitCallback,
  startP2P,
  startRuntimeLoop,
  stopP2PAndWait,
  stopRuntimeLoopAndWait,
} from '../../../runtime';
import { createDirectRuntimeWsRoute } from '../../../node/network/p2p/direct-runtime-bun';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { validateDeliverableEntityInput } from '../../../runtime/delivery/topology/routing-validation';
import type { RoutedEntityInput, RuntimeEntityInputsEnvelope, RuntimeReplica } from '../../../runtime/types';
import { bootstrapHub } from '../../../../scripts/bootstrap-hub';
import { verifyProfileSignature } from '../../../entity/profile/profile-signing';
import { parseProfile } from '../../../entity/profile';
import {
  buildCryptographicProfileFixture,
  certifySingleSignerProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 300 && !predicate(); attempt += 1) await Bun.sleep(5);
  expect(predicate()).toBe(true);
};

const createHub = (seed: string) => {
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  const received: RuntimeEntityInputsEnvelope[] = [];
  const failures: string[] = [];
  const announcements: unknown[] = [];
  const order: string[] = [];
  const route = createDirectRuntimeWsRoute({
    runtimeId,
    runtimeSeed: seed,
    onEntityInputs: (_from, envelope) => { order.push('entity_inputs'); received.push(envelope); },
    onGossipAnnounce: (_from, payload) => { order.push('gossip_announce'); announcements.push(payload); },
    onDeliveryFailure: failure => { failures.push(failure.error); },
  });
  const server = Bun.serve<{ type: 'direct-runtime' }>({
    hostname: '127.0.0.1', port: 0,
    fetch(request, bunServer) {
      const decision = route.maybeUpgrade(request, bunServer);
      return decision.handled ? decision.response : new Response('websocket only', { status: 400 });
    },
    websocket: route.websocket,
  });
  const profile = certifySingleSignerProfileFixture({
    ...buildCryptographicProfileFixture({
      entityId: deriveSingleSignerFixtureEntityId(seed),
      signingSeed: seed,
      name: 'cold outbox hub',
      isHub: true,
      runtimeEncPubKey: pubKeyToHex(deriveEncryptionKeyPair(seed).publicKey),
      lastUpdated: Date.now(),
    }),
    wsUrl: `ws://127.0.0.1:${server.port}${route.path}`,
  }, seed);
  return { runtimeId, route, server, profile, received, failures, announcements, order };
};

/** An Entity of this Runtime with an Account at the hub and one signed proposal, which also certifies its profile. */
const openAtHub = async (env: RuntimeReplica, hub: ReturnType<typeof createHub>) => {
  const owner = createParty(env, '1');
  const state = owner.replica.state;
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction?.chainId || !jurisdiction.depositoryAddress) throw new Error('TEST_JURISDICTION_MISSING');
  if (!(state.accounts instanceof PersistentEntityAccountMap)) throw new Error('TEST_ACCOUNTS_NOT_COMMITTED');
  state.profile.name = 'Cold outbox owner';
  installJurisdictions(env, jurisdiction);
  state.accounts = state.accounts.updated(hub.profile.entityId, makeAccount(owner.id, hub.profile.entityId, {
    chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress,
  }));
  const [sent] = await local(env, owner, [{
    type: 'extendCredit', data: { counterpartyEntityId: hub.profile.entityId, tokenId: 1, amount: 25n },
  }], START);
  if (!sent || sent.to !== hub.profile.entityId) throw new Error('TEST_PROPOSAL_MISSING');
  env.state.eReplicas.set(`${owner.id}:${owner.signer}`, owner.replica);
  return { owner, sent };
};

describe('cold committed Runtime outbox', () => {
  test('a saved command between networks waits for the signed profile of its recipient and stops nothing', async () => {
    const seed = 'cold-command-between-networks';
    const env = createEmptyEnv(seed, 1);
    const hub = createHub(seed + '-hub');
    try {
      const p2p = startP2P(env, { relayUrls: [], signerId: '1' });
      if (!p2p || !env.runtimeId || !env.infrastructure) throw new Error('TEST_P2P_MISSING');
      hub.route.setReady(true);
      const { owner } = await openAtHub(env, hub);
      await p2p.getLocalProfilesForEntities([owner.id]);
      // The wallet was closed right after this frame committed. Profiles are not saved, so the next start knows no hub.
      const command: RoutedEntityInput = {
        entityId: hub.profile.entityId, signerId: hub.runtimeId, runtimeId: hub.runtimeId,
        sourceRuntimeFrame: { height: 1, timestamp: START },
        entityTxs: [{ type: 'runtimeOutput', data: {
          protocol: 'cross-j', sourceEntityId: owner.id, sourceSignerId: owner.signer, targetEntityId: hub.profile.entityId,
          entityTxs: [{ type: 'crossJurisdictionFillNotice', data: {
            orderId: 'cold-order', fillSeq: 1, cumulativeExecutionSourceAmount: 1n, cumulativeExecutionTargetAmount: 1n,
          } }],
        } }],
      };
      env.pendingNetworkOutputs = [command];
      const routing = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();
      await flushCommittedNetworkOutputs(env, routing);
      expect(env.pendingNetworkOutputs).toEqual([command]);
      expect(hasDeliverableCommittedOutputs(env)).toBe(false);

      env.infrastructure.wakeRequested = false;
      await p2p.admitSharedProfiles([hub.profile]);
      expect(env.infrastructure.wakeRequested).toBe(true);
      expect(await p2p.bootstrapEntityRoutes([hub.profile.entityId], 2_000)).toBe(true);
      expect(hasDeliverableCommittedOutputs(env)).toBe(true);
      await flushCommittedNetworkOutputs(env, routing);
      await waitFor(() => hub.received.length === 1);
      expect(env.pendingNetworkOutputs).toEqual([]);

      // A profile that another signer signed proves nothing about this recipient.
      env.pendingNetworkOutputs = [{ ...command, signerId: `0x${'55'.repeat(20)}` }];
      expect(hasDeliverableCommittedOutputs(env)).toBe(false);
    } finally {
      await stopP2PAndWait(env);
      await closeInfraDb(env);
      hub.server.stop(true);
    }
  });

  test('a missing signed source profile parks only its direct FIFO until certification wakes the writer', async () => {
    const seed = 'direct-source-profile-wake';
    const env = createEmptyEnv(seed, 1);
    const hub = createHub(seed + '-hub');
    const other = createHub(seed + '-other');
    try {
      const p2p = startP2P(env, { relayUrls: [], signerId: '1' });
      if (!p2p || !env.runtimeId || !env.infrastructure) throw new Error('TEST_P2P_MISSING');
      for (const peer of [hub, other]) peer.route.setReady(true);
      await p2p.admitSharedProfiles([hub.profile, other.profile]);
      expect(await p2p.bootstrapEntityRoutes([hub.profile.entityId, other.profile.entityId], 2_000)).toBe(true);

      // An Entity joins an already authenticated Runtime. Its signed Account
      // proposal exists before P2P builds the local return route.
      const { owner, sent } = await openAtHub(env, hub);
      const input = { entityId: sent.to, signerId: hub.runtimeId, runtimeId: hub.runtimeId, entityTxs: sent.txs };
      const first = { ...input, sourceRuntimeFrame: { height: 1, timestamp: START } };
      const later = { ...input, entityTxs: [], sourceRuntimeFrame: { height: 2, timestamp: START + 1 } };
      const independent = { ...later, entityId: other.profile.entityId, signerId: other.runtimeId, runtimeId: other.runtimeId };
      env.pendingNetworkOutputs = [first, later];
      expect(hasDeliverableCommittedOutputs(env)).toBe(true);
      expect(p2p.enqueueEntityInputsDelivery(hub.runtimeId, {
        sourceRuntimeId: env.runtimeId, sourceRuntimeHeight: 1, sourceRuntimeTimestamp: START, entityInputs: [input],
      }).code).toBe('P2P_DIRECT_SOURCE_PROFILE_NOT_READY');
      expect(p2p.canDeliver(hub.runtimeId, [later])).toBe(true);
      expect(hasDeliverableCommittedOutputs(env)).toBe(false);
      env.pendingNetworkOutputs.push(independent);
      expect(hasDeliverableCommittedOutputs(env)).toBe(true);
      const routing = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();
      const flush = () => dispatchEntityOutputs(env, (env.pendingNetworkOutputs ?? []).map(row => {
        const output = validateDeliverableEntityInput(row);
        return { output, targetRuntimeId: output.runtimeId };
      }), routing);
      flush();
      expect(env.pendingNetworkOutputs).toEqual([first, later]);
      expect(hasDeliverableCommittedOutputs(env)).toBe(false);
      expect(hub.received).toEqual([]);
      env.infrastructure.wakeRequested = false;
      const [profile] = await p2p.getLocalProfilesForEntities([owner.id]);
      expect(profile && (await verifyProfileSignature(profile)).valid).toBe(true);
      expect(env.infrastructure.wakeRequested).toBe(true);
      expect(hasDeliverableCommittedOutputs(env)).toBe(true);
      flush();
      await waitFor(() => hub.received.length === 2 && other.received.length === 1);
      expect(hub.order).toEqual(['gossip_announce', 'entity_inputs', 'entity_inputs']);
      expect(hub.received.map(frame => frame.sourceRuntimeHeight)).toEqual([1, 2]);
      expect(hub.received[0]?.entityInputs).toEqual([input]);
      expect(env.pendingNetworkOutputs).toEqual([]);
    } finally {
      await stopP2PAndWait(env);
      await closeInfraDb(env);
      hub.server.stop(true);
      other.server.stop(true);
    }
  });

  test('certified routes and new credit limits publish on the authenticated socket without ordinary balance spam', async () => {
    const seed = 'late-local-direct-profile';
    const env = createEmptyEnv(seed, 1);
    env.runtimeConfig = { minFrameDelayMs: 0, loopIntervalMs: 1, storage: { enabled: false } };
    env.activeJurisdiction = 'Late Testnet';
    env.state.jReplicas.set('Late Testnet', {
      name: 'Late Testnet', chainId: 31337, blockNumber: 0n, stateRoot: new Uint8Array(32),
      mempool: [], blockDelayMs: 0, blockTimeMs: 1_000, lastBlockTimestamp: 0,
      position: { x: 0, y: 0, z: 0 }, rpcs: ['http://127.0.0.1:18545'],
      contracts: {
        account: `0x${'11'.repeat(20)}`, depository: `0x${'22'.repeat(20)}`,
        entityRegistry: `0x${'33'.repeat(20)}`, clauseEvaluator: `0x${'44'.repeat(20)}`,
      },
    });
    const hub = createHub(`${seed}-hub`);
    const p2p = startP2P(env, { relayUrls: [], signerId: '1' });
    if (!p2p) throw new Error('TEST_P2P_MISSING');
    try {
      hub.route.setReady(true);
      p2p.setReady(true);
      await p2p.admitSharedProfiles([hub.profile]);
      p2p.prepareEntityRoutes([hub.profile.entityId]);
      await waitFor(() => p2p.canDeliver(hub.runtimeId));
      expect(hub.announcements).toEqual([]);
      const local = await bootstrapHub(env, { name: 'Late owner', seed, signerId: '2' });
      if (!local) throw new Error('TEST_LATE_OWNER_MISSING');
      await p2p.announceProfilesForEntitiesNow([local.entityId]);
      const frame = { height: env.state.height, timestamp: env.state.timestamp };
      const envelope: RuntimeEntityInputsEnvelope = {
        sourceRuntimeId: env.runtimeId!, sourceRuntimeHeight: frame.height, sourceRuntimeTimestamp: frame.timestamp,
        entityInputs: [{ entityId: hub.profile.entityId, signerId: hub.runtimeId, runtimeId: hub.runtimeId, entityTxs: [] }],
      };
      expect(p2p.enqueueEntityInputsDelivery(hub.runtimeId, envelope).outcome).toBe('delivered');
      await waitFor(() => hub.received.length === 1);
      expect(hub.order).toEqual(['gossip_announce', 'entity_inputs']);
      const announcedProfile = async (index: number) => {
        const payload = hub.announcements[index];
        if (!payload || typeof payload !== 'object' || !('profiles' in payload)
          || !Array.isArray(payload.profiles) || payload.profiles.length !== 1) {
          throw new Error(`TEST_EXPECTED_ONE_ANNOUNCED_PROFILE:${index}`);
        }
        const signed = parseProfile(payload.profiles[0]);
        expect((await verifyProfileSignature(signed)).valid).toBe(true);
        return signed;
      };
      const profile = await announcedProfile(0);
      expect(profile.entityId).toBe(local.entityId);
      expect(profile.runtimeId).toBe(env.runtimeId);
      await p2p.announceProfilesForEntitiesNow([local.entityId]);
      expect(p2p.enqueueEntityInputsDelivery(hub.runtimeId, envelope).outcome).toBe('delivered');
      await waitFor(() => hub.received.length === 2);
      expect(hub.order).toEqual(['gossip_announce', 'entity_inputs', 'entity_inputs']);
      expect(hub.announcements).toHaveLength(1);
      expect(hub.failures).toEqual([]);
      const owner = [...env.state.eReplicas.values()].find(replica => replica.entityId === local.entityId)!;
      const installCertifiedAccount = (limit: bigint, offdelta = 0n, publicPinned = true) => {
        const [left, right] = [local.entityId, hub.profile.entityId].sort();
        const account = makeAccount(left!, right!);
        if (publicPinned) account.publicPinned = true;
        putTestAccountDelta(account, { ...account.state.deltas.get(1)!,
          collateral: 0n, ondelta: 0n, offdelta, leftCreditLimit: limit, rightCreditLimit: limit });
        owner.state.accounts = owner.state.accounts.updated(hub.profile.entityId, account);
        const signed = certifySingleSignerProfileFixture(buildLocalEntityProfile(env, owner.state, env.state.timestamp), seed, '2');
        const hanko = signed.metadata.profileHanko;
        if (!hanko || !owner.hankoWitness) throw new Error('TEST_CURRENT_PROFILE_CERTIFICATE_MISSING');
        owner.hankoWitness.set(computeEntityProfileHash(owner.state), {
          hanko, type: 'profile', entityHeight: owner.state.height, createdAt: env.state.timestamp,
        });
        return signed;
      };
      const privateProfile = installCertifiedAccount(100_000_000n, 0n, false);
      expect(privateProfile.accounts).toEqual([]);
      expect(privateProfile.publicAccounts).toEqual([]);
      await p2p.announceProfilesForEntitiesNow([local.entityId]);
      installCertifiedAccount(100_000_000n);
      await p2p.announceProfilesForEntitiesNow([local.entityId]);
      await waitFor(() => hub.announcements.length === 2);
      const initial = await announcedProfile(1);
      expect(initial.accounts[0]?.counterpartyId).toBe(hub.profile.entityId);
      expect(initial.accounts[0]?.tokenCapacities).toEqual({ '1': { inCapacity: 100_000_000n, outCapacity: 100_000_000n } });
      // Two public digits leave this certified increase in the same bucket.
      const sameBucket = installCertifiedAccount(103_000_000n);
      expect(sameBucket.accounts).toEqual(initial.accounts);
      await p2p.announceProfilesForEntitiesNow([local.entityId]);
      // The first visible increase must reach the socket before the heartbeat.
      installCertifiedAccount(110_000_000n);
      await p2p.announceProfilesForEntitiesNow([local.entityId]);
      await waitFor(() => hub.announcements.length === 3);
      const updated = await announcedProfile(2);
      expect(updated.accounts[0]?.tokenCapacities).toEqual({ '1': { inCapacity: 110_000_000n, outCapacity: 110_000_000n } });
      // One atom changes a rounded balance at this boundary, but not the policy.
      const payment = installCertifiedAccount(110_000_000n, 1n);
      expect(payment.accounts[0]?.tokenCapacities).not.toEqual(updated.accounts[0]?.tokenCapacities);
      await p2p.announceProfilesForEntitiesNow([local.entityId]);
      // Drain the same socket before asserting that the payment sent no profile.
      expect(p2p.enqueueEntityInputsDelivery(hub.runtimeId, envelope).outcome).toBe('delivered');
      await waitFor(() => hub.received.length === 3);
      expect(hub.announcements).toHaveLength(3);
      // Restore an idle receiver: no outgoing payment may be required to
      // recreate the authenticated inbound route for an existing Account.
      await stopP2PAndWait(env);
      await waitFor(() => !hub.route.hasOpenSession(env.runtimeId!));
      owner.state.accounts = PersistentEntityAccountMap.fromMap(
        new Map([[hub.profile.entityId, makeAccount(local.entityId, hub.profile.entityId)]]),
        local.entityId, computeEntityAccountValueHash,
      );
      env.pendingNetworkOutputs = [];
      const restored = startP2P(env, { relayUrls: [], signerId: '1' });
      if (!restored) throw new Error('TEST_RESTORED_P2P_MISSING');
      await restored.admitSharedProfiles([hub.profile]);
      await waitFor(() => hub.route.canDeliver(env.runtimeId!));
      expect(env.pendingNetworkOutputs).toEqual([]);
      expect(hub.received).toHaveLength(3);

    } finally {
      await stopRuntimeLoopAndWait(env, 1_000);
      await stopP2PAndWait(env);
      await closeInfraDb(env);
      hub.server.stop(true);
    }
  });
  for (const profileTiming of ['before-startup', 'after-startup'] as const) {
    test(`dials a ${profileTiming} signed hub without unrelated inputs, then sends only when ready`, async () => {
      const label = `cold-outbox-${profileTiming}-${crypto.randomUUID()}`;
      const env = createEmptyEnv(label, 1);
      const hub = createHub(`${label}-hub`);
      const frame = { height: 7, timestamp: Date.now() };
      env.state.height = frame.height;
      env.state.timestamp = frame.timestamp;
      const sourceRuntimeId = env.runtimeId;
      if (!sourceRuntimeId) throw new Error('TEST_SOURCE_RUNTIME_ID_MISSING');
      const output = validateDeliverableEntityInput({
        runtimeId: hub.runtimeId,
        entityId: hub.profile.entityId,
        signerId: hub.runtimeId,
        entityTxs: [],
        sourceRuntimeFrame: frame,
      });
      const config = { relayUrls: [], signerId: '1' };
      const firstP2P = startP2P(env, config);
      if (!firstP2P) throw new Error('TEST_P2P_MISSING');
      const commits: number[] = [];
      const unsubscribe = registerRuntimeFrameCommitCallback(env, committed => { commits.push(committed.height); });
      try {
        if (profileTiming === 'before-startup') {
          await firstP2P.admitSharedProfiles([hub.profile]);
          expect(firstP2P.getVerifiedRuntimeRoute(hub.profile.entityId)?.runtimeId).toBe(hub.runtimeId);
          await stopP2PAndWait(env);
        }
        // Enter at the recovered committed-outbox boundary. The real Runtime
        // loop must open a cold transport itself: no input, flush, or fabricated
        // frame may be used to make the blocked queue look drained.
        env.pendingNetworkOutputs = [output];
        startRuntimeLoop(env);
        const p2p = startP2P(env, config);
        if (!p2p) throw new Error('TEST_P2P_MISSING');
        if (profileTiming === 'after-startup') await p2p.admitSharedProfiles([hub.profile]);
        expect(p2p.getVerifiedRuntimeRoute(hub.profile.entityId)?.runtimeId).toBe(hub.runtimeId);
        await waitFor(() => hub.route.hasOpenSession(sourceRuntimeId));
        // The server can finish authentication before the client receives it.
        await waitFor(() => p2p.getDirectPeerState().some(peer => peer.runtimeId === hub.runtimeId && peer.open));
        expect(p2p.getDirectPeerState()).toMatchObject([{ runtimeId: hub.runtimeId, open: true }]);
        expect(p2p.canDeliver(hub.runtimeId)).toBe(false);
        expect(env.pendingNetworkOutputs).toEqual([output]);
        expect(hub.received).toEqual([]);
        expect(commits).toEqual([]);

        hub.route.setReady(true);
        await waitFor(() => hub.received.length === 1 && env.pendingNetworkOutputs?.length === 0);
        const { sourceRuntimeFrame: _frame, ...input } = output;
        expect(hub.received).toEqual([{
          sourceRuntimeId,
          sourceRuntimeHeight: frame.height,
          sourceRuntimeTimestamp: frame.timestamp,
          entityInputs: [input],
        }]);
        expect(env.runtimeMempool).toMatchObject({ runtimeTxs: [], entityInputs: [] });
        expect(env.state.height).toBe(frame.height);
        expect(env.state.timestamp).toBe(frame.timestamp);
        expect(commits).toEqual([]);
        expect(hub.failures).toEqual([]);
        expect(env.infrastructure?.halted).not.toBe(true);
      } finally {
        unsubscribe();
        try {
          expect(await stopRuntimeLoopAndWait(env, 1_000)).toBe(true);
          await stopP2PAndWait(env);
          await closeInfraDb(env);
        } finally {
          hub.server.stop(true);
        }
      }
    });
  }
});
