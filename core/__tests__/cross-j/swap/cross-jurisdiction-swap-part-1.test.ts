import { describe, expect, test } from 'bun:test';

import { applyEntityTx } from '../../../entity/tx/apply';

import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';
import { applyAccountInput } from '../../../account/consensus';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { computeCanonicalEntityConsensusStateHash } from '../../../entity/consensus/state-root';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { createTestJReplica } from '../../helpers/j-replica';

import { applyEntityInput, mergeEntityInputs } from '../../../entity/consensus/index';

import {
  appendDefaultProposerCrossJMaterializations,
  selectCrossJOpeningAccountProposalTxs,
} from '../../../entity/transition/cross-j-proposer-materialization';

import { createEmptyEnv } from '../../../runtime';

import type { AccountTx } from '../../../types/account';
import type { EntityInput, EntityReplica } from '../../../entity/types';
import type { RoutedEntityInput } from '../../../runtime/types';
import type { EntityTx } from '../../../types/entity-tx';

import { generateLazyEntityId } from '../../../entity/factory';

import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';

import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import {
  applyCertifiedEntityHeadPlan,
  buildCertifiedEntityHeadPlan,
} from '../../../entity/consensus/certified-head-plan';
import { resolveEntityProposerId } from '../../../runtime/delivery/entity-output-signer';
import { forkEntityReplicaForInput } from '../../../entity/replica/replica-clone';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { buildCanonicalEntityReplicaSnapshot } from '../../../node/storage/wal/snapshot';
import { buildStorageLiveReplicaMetaCommitment } from '../../../node/storage/replica/replicas';
import { verifyRecoveryJournalFrame } from '../../../node/storage/recovery/journal/verification';
import type { EntityInfraContext } from '../../../types/entity/infra-context';
import { collectReplicaMempoolWakeInputs } from '../../../runtime/mempool/work';
import { safeStringify } from '../../../protocol/serialization';

import {
  buildCrossJurisdictionPullBinding,
  buildPreparedCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
  cloneCrossJurisdictionRoute,
} from '../../../extensions/cross-j/index';

import { verifyHashLadderBinary } from '../../../protocol/htlc/hash-ladder';

import { signEntityHashes } from '../../../hanko/signing';
import { encodeHankoEnvelope } from '../../../hanko/codec';

import { applyMergedEntityInputs } from '../../../runtime/mempool/entity-inputs';
import { admitAtomicCrossJAccountInputs, markPotentialAtomicCrossJInputPairs } from '../../../runtime/frame/cross-j/atomic-admission';

import {
  selectPotentialCrossJAccountInputPairs,
  selectMatchedCrossJAccountInputPairs,
  type RuntimeEntityRoutingDeps,
} from '../../../runtime/delivery/topology/entity-routing';

import {
  putTestAccountDelta,
  getTestAccountForWrite,
  addReplica,
  addr,
  entity,
  installJurisdictions,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  provisionTestEntityEncryptionKey,
  registerTestSigner,
  secret,
} from '../../helpers/cross-j';

import { canonicalizeProfile, type Profile } from '../../../entity/profile';
import { computeProfileHash, computeProfileRouteHash, verifyProfileSignature } from '../../../entity/profile/profile-signing';
import { buildSingleSignerHanko } from '../../../hanko/batch';
import { getSignerPrivateKey, signDigest } from '../../../account/crypto';

import { LIMITS } from '../../../config/constants';

const makeLocalCrossJRoutingDeps = (): RuntimeEntityRoutingDeps => ({
  ensureRuntimeInfrastructure: current => {
    if (!current.infrastructure) throw new Error('TEST_RUNTIME_STATE_REQUIRED');
    return current.infrastructure;
  },
  enqueueRuntimeInputs: () => {
    throw new Error('TEST_UNEXPECTED_RUNTIME_REQUEUE');
  },
  hasLocalSignerForEntity: (current, entityId) =>
    Array.from(current.state.eReplicas.values()).some(replica => replica.entityId.toLowerCase() === entityId.toLowerCase()),
  hasLocalSignerForEntitySigner: (current, entityId, signerId) =>
    Array.from(current.state.eReplicas.values()).some(
      replica =>
        replica.entityId.toLowerCase() === entityId.toLowerCase() &&
        replica.signerId.toLowerCase() === signerId.toLowerCase(),
    ),
  resolveSoleLocalSignerForEntity: (current, entityId) => {
    const signers = Array.from(current.state.eReplicas.values())
      .filter(replica => replica.entityId.toLowerCase() === entityId.toLowerCase())
      .map(replica => replica.signerId);
    return signers.length === 1 ? signers[0]! : null;
  },
  getP2P: () => null,
});

const publishTestRuntimeCheckpoint = (env: RuntimeReplica): void => {
  applyCertifiedEntityHeadPlan(env, buildCertifiedEntityHeadPlan(env));
};

const installTestGenesisLineage = (env: RuntimeReplica): void => {
  applyCertifiedEntityHeadPlan(env, buildCertifiedEntityHeadPlan(env));
};

const registerVerifiedOwnerRoute = (
  env: ReturnType<typeof createEmptyEnv>,
  entityId: string,
  signerId: string,
  runtimeId: string,
): void => {
  env.infrastructure!.verifiedProfileRoutes ??= new Map();
  env.infrastructure!.verifiedProfileRoutes.set(entityId.toLowerCase(), {
    runtimeId: runtimeId.toLowerCase(),
    runtimeSignerId: signerId.toLowerCase(),
    runtimeEncPubKey: '',
    lastUpdated: env.state.timestamp,
  });
};

const registerCryptographicallyVerifiedProfileRoute = async (
  env: ReturnType<typeof createEmptyEnv>,
  profile: Profile,
): Promise<void> => {
  const verification = await verifyProfileSignature(profile);
  if (!verification.valid || !verification.signerId) {
    throw new Error(
      `TEST_PROFILE_ROUTE_INVALID:entity=${profile.entityId}:reason=${verification.reason ?? 'unknown'}`,
    );
  }
  env.infrastructure!.verifiedProfileRoutes ??= new Map();
  env.infrastructure!.verifiedProfileRoutes.set(profile.entityId.toLowerCase(), {
    runtimeId: profile.runtimeId.toLowerCase(),
    runtimeSignerId: verification.signerId.toLowerCase(),
    runtimeEncPubKey: profile.runtimeEncPubKey,
    lastUpdated: profile.lastUpdated,
  });
};

const certifyNamedSignerProfile = (
  env: ReturnType<typeof createEmptyEnv>,
  profile: Profile,
  signerId: string,
): Profile => {
  const privateKey = getSignerPrivateKey(env, signerId);
  const entityCertified = canonicalizeProfile({
    ...profile,
    metadata: {
      ...profile.metadata,
      profileHanko: buildSingleSignerHanko(profile.entityId, computeProfileHash(profile), privateKey),
    },
  });
  return canonicalizeProfile({
    ...entityCertified,
    runtimeSignature: signDigest(env, signerId, computeProfileRouteHash(entityCertified)),
  });
};

describe('cross-jurisdiction hashledger swap', () => {
  test('atomic Account pair rejection preserves both siblings and intact retry equals control', async () => {
    const seed = 'atomic-signed-account-pair';
    const fixture = async () => {
      const env = createEmptyEnv(seed);
      env.state.timestamp = 10_000;
      env.quietRuntimeLogs = true;
      const jurisdiction = makeJurisdiction('AtomicPair', 31337, 'd1', 'd2');
      env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
        name: jurisdiction.name, chainId: jurisdiction.chainId, rpcs: [],
        contracts: {
          depository: jurisdiction.depositoryAddress,
          entityRegistry: jurisdiction.entityRegistryAddress,
          account: addr('98'), clauseEvaluator: addr('99'),
        },
      }));
      const senderSigner = registerTestSigner(env, seed, 'sender');
      const sender = generateLazyEntityId([senderSigner], 1n).toLowerCase();
      const context = createAccountConsensusContext(env);
      const inputs: RoutedEntityInput[] = [];
      for (const label of ['first', 'second']) {
        const signerId = registerTestSigner(env, seed, label);
        const entityId = generateLazyEntityId([signerId], 1n).toLowerCase();
        const state = makeState(entityId, signerId, jurisdiction, sender);
        addReplica(env, state, signerId);
        const account = makeAccount(sender, entityId, jurisdiction);
        const admitted = await applyAccountInput(context, account, {
          kind: 'enqueue',
          txs: [{ type: 'direct_payment', data: {
            tokenId: 1, amount: 10n, route: [entityId], deliveryMode: 'direct',
            fromEntityId: sender, toEntityId: entityId,
          } }],
        });
        if (!admitted.ok) throw new Error('ATOMIC_PAIR_PAYMENT_ADMISSION_FAILED');
        const proposed = await proposeAccountFrame(context, account, env.state.timestamp, 0);
        if (!proposed.ok || proposed.outcome !== 'proposed' || proposed.accountInput.kind !== 'ack_frame') {
          throw new Error('ATOMIC_PAIR_PROPOSAL_MISSING');
        }
        const input = proposed.accountInput;
        const hashes = proposed.hashesToSign ?? [];
        const hankos = await signEntityHashes(env, sender, senderSigner, hashes.map(row => row.hash));
        const signatures = new Map(hashes.map((row, index) => [row.hash, hankos[index]]));
        const frameHanko = signatures.get(input.proposal.frame.stateHash);
        if (!frameHanko) throw new Error('ATOMIC_PAIR_FRAME_HANKO_MISSING');
        input.proposal.frameHanko = frameHanko;
        if (input.proposal.disputeHanko) {
          const hanko = signatures.get(input.proposal.disputeHanko.hash);
          if (!hanko) throw new Error('ATOMIC_PAIR_DISPUTE_HANKO_MISSING');
          input.proposal.disputeHanko.hanko = hanko;
        }
        // This is the Runtime's post-admission boundary: the pair marker is
        // already assigned, while Account signatures still verify in order.
        inputs.push({
          entityId,
          signerId,
          from: addr('f0'),
          sourceRuntimeFrame: { height: 1, timestamp: env.state.timestamp },
          atomicCrossJurisdictionPair: { phase: 'proposal', pairKey: seed },
          entityTxs: [{ type: 'accountInput', data: input }],
        });
      }
      installTestGenesisLineage(env);
      const authority = new TsAccountWorkerAuthority(env, 1);
      env.accountAuthorityExecutionMode = 'cutover';
      env.accountAuthorityEntityStageProvider = authority.provider;
      const snapshot = () => safeStringify([...env.state.eReplicas.values()]
        .map(replica => ({
          entityRoot: computeCanonicalEntityConsensusStateHash(replica.state),
          accountsRoot: replica.state.accounts.rootHash(),
          replica: buildCanonicalEntityReplicaSnapshot(replica),
        })));
      return { env, inputs, authority, snapshot, sender };
    };
    const victim = await fixture();
    const control = await fixture();
    const live = await fixture();
    const replayed = await fixture();
    try {
      const before = victim.snapshot();
      expect(before).toBe(control.snapshot());
      const invalid = structuredClone(victim.inputs);
      const first = invalid[0]?.entityTxs[0];
      const second = invalid[1]?.entityTxs[0];
      if (first?.type !== 'accountInput' || first.data.kind !== 'ack_frame'
        || second?.type !== 'accountInput' || second.data.kind !== 'ack_frame') {
        throw new Error('ATOMIC_PAIR_SIGNED_INPUTS_MISSING');
      }
      // A correctly encoded signature for the other Account must not certify
      // this Account's hash. The valid first candidate must remain unpublished.
      second.data.proposal.frameHanko = first.data.proposal.frameHanko;
      const visited: string[] = [];
      const rejected = await applyMergedEntityInputs(victim.env, invalid, [], {
        isReplay: false,
        routingDeps: makeLocalCrossJRoutingDeps(),
        beforeEntityApply: entityId => { visited.push(entityId); },
      });
      expect(visited).toEqual(victim.inputs.map(input => input.entityId));
      expect(rejected.inputOutcomes.map(row => [row.inputIndex, row.outcome.kind])).toEqual([
        [0, 'rejected'], [1, 'rejected'],
      ]);
      expect(rejected.rejectedAtomicPairs).toHaveLength(1);
      expect(rejected.entityOutbox).toEqual([]);
      expect(rejected.jOutbox).toEqual([]);
      expect(victim.snapshot()).toBe(before);

      const options = { isReplay: false, routingDeps: makeLocalCrossJRoutingDeps() };
      const retry = await applyMergedEntityInputs(victim.env, structuredClone(victim.inputs), [], options);
      const clean = await applyMergedEntityInputs(control.env, structuredClone(control.inputs), [], options);
      expect(retry.rejectedAtomicPairs).toEqual([]);
      expect(retry.inputOutcomes.map(row => row.outcome.kind)).toEqual(['committed', 'committed']);
      expect(victim.snapshot()).not.toBe(before);
      expect(victim.snapshot()).toBe(control.snapshot());
      expect(safeStringify(retry.entityOutbox)).toBe(safeStringify(clean.entityOutbox));
      expect(safeStringify(retry.jOutbox)).toBe(safeStringify(clean.jOutbox));
      expect(retry.entityOutbox).toHaveLength(2);
      for (const replica of victim.env.state.eReplicas.values()) {
        expect(replica.state.accounts.get(victim.sender)?.currentHeight).toBe(1);
      }

      // The WAL has no row for a rejected pair. Two peers whose inputs surround
      // it must still commit the Entity frames that replay of those rows derives.
      const [leg] = live.inputs;
      if (!leg) throw new Error('ATOMIC_PAIR_LEG_MISSING');
      const chat = (peer: string): RoutedEntityInput => ({
        entityId: leg.entityId, signerId: leg.signerId, from: addr(peer),
        sourceRuntimeFrame: { height: 1, timestamp: live.env.state.timestamp },
        entityTxs: [{ type: 'chat', data: { from: leg.signerId, message: peer } }],
      });
      let batch: readonly RoutedEntityInput[] = [chat('a1'), ...invalid, chat('a2')];
      for (let frames = 0; batch.length > 0; frames += 1) {
        expect(frames).toBeLessThan(3);
        const committed = await applyMergedEntityInputs(live.env, [...batch], [], options);
        const replay = await applyMergedEntityInputs(replayed.env, structuredClone(committed.appliedEntityInputs), [],
          { ...options, isReplay: true });
        expect([...replay.entityContexts.keys()]).toEqual([...committed.entityContexts.keys()]);
        expect(safeStringify(replay.entityOutbox)).toBe(safeStringify(committed.entityOutbox));
        expect(replayed.snapshot()).toBe(live.snapshot());
        batch = committed.deferredEntityInputs;
      }
      expect(live.env.state.eReplicas.get(`${leg.entityId}:${leg.signerId}`)?.state.height).toBe(2);
    } finally {
      await live.authority.close();
      await replayed.authority.close();
      await victim.authority.close();
      await control.authority.close();
    }
  });

  const makeTargetDisputeRouteSelectionFixture = (scenario: string) => {
    const env = createEmptyEnv(scenario);
    env.scenarioMode = true;
    env.state.timestamp = 50_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Ethereum', 1, '11', '12');
    const targetJ = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('51');
    const sourceHub = entity('52');
    const targetHub = entity('53');
    const targetUser = entity('54');
    const sourceSigner = addr('81');
    const targetSigner = addr('82');
    const state = makeState(targetUser, targetSigner, targetJ, targetHub);
    const sourceState = makeState(sourceUser, sourceSigner, sourceJ, sourceHub);
    addReplica(env, sourceState, sourceSigner);
    addReplica(env, state, targetSigner);
    const buildRoute = (
      orderId: string,
      options: {
        status?: 'resting' | 'settled' | 'cancelled' | 'failed';
        targetHub?: string;
        withoutTargetPull?: boolean;
      } = {},
    ) => {
      const route = {
        ...buildPreparedCrossJurisdictionRoute(
          {
            orderId,
            sourceSignerId: sourceSigner,
            source: {
              jurisdiction: jref(sourceJ),
              entityId: sourceUser,
              counterpartyEntityId: sourceHub,
              tokenId: 1,
              amount: 100n,
            },
            target: {
              jurisdiction: jref(targetJ),
              entityId: options.targetHub ?? targetHub,
              counterpartyEntityId: targetUser,
              tokenId: 1,
              amount: 90n,
            },
            status: 'resting',
            createdAt: env.state.timestamp,
            updatedAt: env.state.timestamp,
          },
          { runtimeSeed: 'test-seed', now: env.state.timestamp },
        ),
        status: options.status ?? 'resting',
      };
      if (options.withoutTargetPull) delete route.targetPull;
      return route;
    };
    return { env, state, sourceUser, sourceHub, targetHub, sourceSigner, buildRoute };
  };

  test('cross-j close proposals are accepted only as one exact source+target cohort', async () => {
    const env = createEmptyEnv('cross-j-close-cohort');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Source', 1, '11', '12');
    const targetJ = makeJurisdiction('Target', 2, '21', '22');
    const sourceUser = entity('51');
    const sourceHub = entity('52');
    const targetHub = entity('53');
    const targetUser = entity('54');
    const sourceUserSigner = addr('55');
    const targetUserSigner = addr('56');
    addReplica(env, makeState(sourceUser, sourceUserSigner, sourceJ, sourceHub), sourceUserSigner);
    addReplica(env, makeState(targetUser, targetUserSigner, targetJ, targetHub), targetUserSigner);
    const route = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-j-close-cohort',
        source: {
          jurisdiction: jref(sourceJ),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 1_000n,
        },
        target: {
          jurisdiction: jref(targetJ),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 900n,
        },
        status: 'clearing',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: env.runtimeSeed, now: env.state.timestamp },
    );
    const closeInput = (
      entityId: string,
      signerId: string,
      fromEntityId: string,
      pullId: string,
      account: ReturnType<typeof makeAccount>,
      binary = '0x',
    ): RoutedEntityInput => ({
      entityId,
      signerId,
      from: env.runtimeId,
      runtimeId: env.runtimeId,
      sourceRuntimeFrame: { height: 7, timestamp: env.state.timestamp },
      entityTxs: [
        {
          type: 'accountInput',
          data: {
            kind: 'ack_frame',
            fromEntityId,
            toEntityId: entityId,
            domain: account.state.domain,
            disputeConfig: account.state.disputeConfig,
            proposal: {
              frame: {
                ...account.currentFrame,
                height: 1,
                timestamp: env.state.timestamp,
                stateHash: secret('57'),
                accountStateRoot: secret('58'),
                accountTxs: [
                  {
                    type: 'cross_pull_close',
                    data: {
                      pullId,
                      crossJurisdiction: buildCrossJurisdictionPullBinding(route, entityId === sourceUser ? 'source' : 'target'),
                      binary,
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    });
    const sourceInput = closeInput(
      sourceUser,
      sourceUserSigner,
      sourceHub,
      route.sourcePull!.pullId,
      makeAccount(sourceUser, sourceHub, sourceJ),
    );
    const targetInput = closeInput(
      targetUser,
      targetUserSigner,
      targetHub,
      route.targetPull!.pullId,
      makeAccount(targetUser, targetHub, targetJ),
    );

    expect(selectPotentialCrossJAccountInputPairs([sourceInput])).toEqual([]);
    expect(selectMatchedCrossJAccountInputPairs(env, [sourceInput]).inputs).toEqual([]);
    expect(selectPotentialCrossJAccountInputPairs([sourceInput, targetInput])).toHaveLength(1);
    expect(selectMatchedCrossJAccountInputPairs(env, [sourceInput, targetInput])).toMatchObject({
      inputs: [sourceInput, targetInput],
      rejectedLegs: [],
    });

    const mismatchedTarget = closeInput(
      targetUser,
      targetUserSigner,
      targetHub,
      route.targetPull!.pullId,
      makeAccount(targetUser, targetHub, targetJ),
      `0x${'00'.repeat(32)}`,
    );
    expect(selectPotentialCrossJAccountInputPairs([sourceInput, mismatchedTarget])).toEqual([]);
    expect(selectMatchedCrossJAccountInputPairs(env, [sourceInput, mismatchedTarget]).inputs).toEqual([]);

    // Three unrelated ACKs for either recipient must survive once, outside the atomic pair.
    const legs = [sourceInput, targetInput].map(input => ({ ...input, from: addr('f0') }));
    const roots = () => [...env.state.eReplicas.values()].map(({ state }) =>
      [computeCanonicalEntityConsensusStateHash(state), state.accounts.rootHash()]);
    const before = roots();
    for (const leg of legs) {
      const jurisdiction = leg.entityId === sourceUser ? sourceJ : targetJ;
      const acks = ['a1', 'a2', 'a3'].map((byte): EntityTx => {
        const fromEntityId = entity(byte);
        const { domain, disputeConfig } = makeAccount(fromEntityId, leg.entityId, jurisdiction).state;
        return { type: 'accountInput', data: {
          kind: 'ack', fromEntityId, toEntityId: leg.entityId, domain, disputeConfig,
          ack: { height: 1, frameHash: secret(byte) },
        } };
      });
      const separate = [...legs, ...acks.map(tx => ({ ...leg, entityTxs: [tx] }))];
      const isolated = mergeEntityInputs(markPotentialAtomicCrossJInputPairs(separate));
      const split = admitAtomicCrossJAccountInputs(env, isolated, false);
      expect(split.pairs).toMatchObject([{ sourceInputIndex: 0, targetInputIndex: 1 }]);
      expect(split.inputs.map(input => input.entityTxs)).toEqual([sourceInput.entityTxs, targetInput.entityTxs, acks]);

      // A sender can also deliver all four in one envelope. Reject both legs before staging.
      const packed = legs.map(input => input === leg
        ? { ...leg, entityTxs: [...(leg.entityTxs ?? []), ...acks] } : input);
      const merged = mergeEntityInputs(markPotentialAtomicCrossJInputPairs(packed));
      const admitted = admitAtomicCrossJAccountInputs(env, merged, false);
      expect(admitted.pairs).toHaveLength(1);
      const rejected = await applyMergedEntityInputs(env, admitted.inputs, [], {
        isReplay: false, routingDeps: makeLocalCrossJRoutingDeps(),
        beforeEntityApply: () => { throw new Error('OVERSIZED_ATOMIC_LEG_STAGED'); },
      });
      const code = 'CROSS_J_ACCOUNT_PAIR_PROTOCOL_REJECTED';
      expect(rejected.rejectedAtomicPairs).toMatchObject([{
        code, inputIndexes: [0, 1],
        detail: expect.stringContaining(`RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_COUNT_INVALID:${leg.entityId}:4`),
      }]);
      expect(rejected.inputOutcomes).toEqual([0, 1].map(inputIndex => ({
        inputIndex, outcome: { kind: 'rejected', code }, entityFrameCommitted: false, committedAccountFrames: [],
      })));
      expect(rejected.appliedEntityInputs).toEqual([]);
      expect(rejected.entityOutbox).toEqual([]);
      expect(rejected.jOutbox).toEqual([]);
      expect(rejected.deferredEntityInputs).toEqual([{ ...leg, entityTxs: acks }]);
      expect(roots()).toEqual(before);
    }

    // Pure ACK cohorts must still pair when an unrelated input rides in the same batch,
    // and must reject ambiguous 3-leg ACK groups or mismatched origins.
    const pairKey = 'ack-cohort-independent-of-unrelated';
    const makeAckLeg = (entityId: string, signerId: string, jurisdiction: typeof sourceJ, from?: string): RoutedEntityInput => {
      const peer = entityId === sourceUser ? sourceHub : targetHub;
      const { domain, disputeConfig } = makeAccount(peer, entityId, jurisdiction).state;
      return {
        runtimeId: addr('e1'),
        entityId,
        signerId,
        ...(from ? { from } : {}),
        sourceRuntimeFrame: { height: 7, timestamp: 1000 },
        atomicCrossJurisdictionPair: { phase: 'ack', pairKey },
        entityTxs: [{
          type: 'accountInput',
          data: {
            kind: 'ack',
            fromEntityId: peer,
            toEntityId: entityId,
            domain,
            disputeConfig,
            ack: { height: 1, frameHash: secret('c1') },
          },
        }],
      };
    };
    const ackA = makeAckLeg(sourceUser, sourceUserSigner, sourceJ, addr('f0'));
    const ackB = makeAckLeg(targetUser, targetUserSigner, targetJ, addr('f0'));
    const ackA8 = { ...makeAckLeg(sourceUser, sourceUserSigner, sourceJ, addr('f0')), sourceRuntimeFrame: { height: 8, timestamp: 1100 } };
    const ackB8 = { ...makeAckLeg(targetUser, targetUserSigner, targetJ, addr('f0')), sourceRuntimeFrame: { height: 8, timestamp: 1100 } };
    const unrelated: RoutedEntityInput = {
      runtimeId: addr('e1'),
      entityId: sourceHub,
      signerId: addr('57'),
      from: addr('f0'),
      entityTxs: [],
    };
    expect(selectPotentialCrossJAccountInputPairs([unrelated, ackA, ackB])).toEqual([
      { pairKey, sourceInputIndex: 1, targetInputIndex: 2 },
    ]);
    expect(selectPotentialCrossJAccountInputPairs([ackA, ackB, ackA8, ackB8])).toEqual([
      { pairKey, sourceInputIndex: 0, targetInputIndex: 1 },
      { pairKey, sourceInputIndex: 2, targetInputIndex: 3 },
    ]);
    expect(selectPotentialCrossJAccountInputPairs([ackA, makeAckLeg(targetUser, targetUserSigner, targetJ, addr('f1'))])).toEqual([]);
    expect(selectPotentialCrossJAccountInputPairs([ackA, ackB, makeAckLeg(sourceHub, addr('57'), sourceJ, addr('f0'))])).toEqual([]);
  });

  test('source hub materializes cross-j commitments once and validators replay them under different seeds', async () => {
    const proposerEnv = createEmptyEnv('cross-j-private-seed-a');
    const validatorEnv = createEmptyEnv('cross-j-private-seed-b');
    proposerEnv.state.timestamp = 10_000;
    validatorEnv.state.timestamp = 10_000;
    const sourceJ = makeJurisdiction('Source', 1, '11', '12');
    const targetJ = makeJurisdiction('Target', 2, '21', '22');
    const sourceUser = entity('61');
    const sourceHub = entity('62');
    const targetHub = entity('63');
    const targetUser = entity('64');
    const sourceUserSigner = addr('68');
    const sourceHubSigner = addr('65');
    const targetHubSigner = addr('66');
    const baseRoute = withCanonicalCrossJurisdictionRouteHash({
      orderId: 'cross-j-seed-independent-replay',
      sourceSignerId: sourceUserSigner,
      sourceHubSignerId: sourceHubSigner,
      targetHubSignerId: targetHubSigner,
      targetSignerId: addr('67'),
      source: {
        jurisdiction: jref(sourceJ),
        entityId: sourceUser,
        counterpartyEntityId: sourceHub,
        tokenId: 1,
        amount: 1_000_000n,
      },
      target: {
        jurisdiction: jref(targetJ),
        entityId: targetHub,
        counterpartyEntityId: targetUser,
        tokenId: 2,
        amount: 900_000_000_000_000_000n,
      },
      status: 'intent',
      createdAt: 10_000,
      updatedAt: 10_000,
    });
    const proposerState = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser);
    const proposerTargetHubState = makeState(targetHub, targetHubSigner, targetJ, targetUser);
    proposerState.timestamp = 10_000;
    proposerTargetHubState.timestamp = 10_000;
    const targetAccount = getTestAccountForWrite(proposerTargetHubState, targetUser);
    putTestAccountDelta(targetAccount, { ...targetAccount.state.deltas.get(1)!, tokenId: 2 });
    const validatorState = createEntityFrameCandidateState(proposerState);
    const validatorTargetHubState = createEntityFrameCandidateState(proposerTargetHubState);
    installJurisdictions(proposerEnv, sourceJ, targetJ);
    installJurisdictions(validatorEnv, sourceJ, targetJ);
    addReplica(proposerEnv, proposerState, sourceHubSigner);
    addReplica(proposerEnv, proposerTargetHubState, targetHubSigner);
    addReplica(validatorEnv, validatorState, sourceHubSigner);
    addReplica(validatorEnv, validatorTargetHubState, targetHubSigner);
    const rawTx = { type: 'prepareCrossJurisdictionSwap', data: { route: baseRoute } } as const;
    const proposerRaw = await applyEntityTx(proposerEnv, proposerState, rawTx);
    const validatorRaw = await applyEntityTx(validatorEnv, validatorState, rawTx);
    const proposerReplica = {
      ...(proposerEnv.state.eReplicas.get(`${sourceHub}:${sourceHubSigner}`) as EntityReplica),
      state: proposerRaw.newState,
    };
    const materialized = appendDefaultProposerCrossJMaterializations(proposerEnv, proposerReplica, []);
    expect(materialized).toHaveLength(1);
    expect(materialized[0]?.type).toBe('materializeCrossJurisdictionSwap');
    // A company that needs two signatures cannot answer both halves in one step, so the hub proposes neither.
    const signedByTwo = (state: EntityState, user: string): EntityState => {
      const next = createEntityFrameCandidateState(state);
      getTestAccountForWrite(next, user).counterpartyFrameHanko = encodeHankoEnvelope({
        placeholders: [secret('01'), secret('02')] as [`0x${string}`, `0x${string}`],
        packedSignatures: '0x',
        claims: [{
          entityId: user as `0x${string}`, entityIndexes: [0n, 1n], weights: [1n, 1n], threshold: 2n,
          boardChangeDelay: 0n, controlChangeDelay: 0n, dividendChangeDelay: 0n,
        }],
      });
      return next;
    };
    const targetHubKey = `${targetHub}:${targetHubSigner}`;
    const targetHubReplica = proposerEnv.state.eReplicas.get(targetHubKey) as EntityReplica;
    expect(appendDefaultProposerCrossJMaterializations(
      proposerEnv, { ...proposerReplica, state: signedByTwo(proposerRaw.newState, sourceUser) }, [],
    )).toEqual([]);
    proposerEnv.state.eReplicas.set(targetHubKey, { ...targetHubReplica, state: signedByTwo(targetHubReplica.state, targetUser) });
    expect(appendDefaultProposerCrossJMaterializations(proposerEnv, proposerReplica, [])).toEqual([]);
    proposerEnv.state.eReplicas.set(targetHubKey, targetHubReplica);
    const preparedRoute = (
      materialized[0] as Extract<
        EntityTx,
        {
          type: 'materializeCrossJurisdictionSwap';
        }
      >
    ).data.route;
    const validatorSeedRoute = buildPreparedCrossJurisdictionRoute(baseRoute, {
      runtimeSeed: validatorEnv.runtimeSeed,
      now: validatorEnv.state.timestamp,
    });
    expect(validatorSeedRoute.sourcePull?.fullHash).not.toBe(preparedRoute.sourcePull?.fullHash);

    const proposer = await applyEntityTx(proposerEnv, proposerRaw.newState, materialized[0]!);
    const validator = await applyEntityTx(validatorEnv, validatorRaw.newState, materialized[0]!);
    const sourceRegistration = proposer.outputs.find(output => output.entityId === sourceHub)?.entityTxs?.[0];
    if (sourceRegistration?.type !== 'registerCrossJurisdictionSwap') {
      throw new Error('TEST_CROSS_J_SOURCE_REGISTRATION_REQUIRED');
    }
    const proposerRegistered = await applyEntityTx(proposerEnv, proposer.newState, sourceRegistration);
    const validatorRegistered = await applyEntityTx(validatorEnv, validator.newState, sourceRegistration);

    expect(proposerRegistered.newState.crossJurisdictionSwaps?.get(baseRoute.orderId)?.sourcePull).toEqual(
      preparedRoute.sourcePull,
    );
    expect(validatorRegistered.newState.crossJurisdictionSwaps?.get(baseRoute.orderId)?.sourcePull).toEqual(
      preparedRoute.sourcePull,
    );
    expect(validator.outputs).toEqual(proposer.outputs);
    expect(validatorRegistered.accountTxs).toEqual(proposerRegistered.accountTxs);

    const buildClearingState = (state: EntityState): EntityState => {
      const next = createEntityFrameCandidateState(state);
      const committed = next.crossJurisdictionSwaps?.get(baseRoute.orderId);
      if (!committed?.sourcePull) throw new Error('TEST_CROSS_J_SOURCE_PULL_REQUIRED');
      const clearingRoute = {
        ...committed,
        status: 'partially_filled' as const,
        fillSeq: 1,
        cumulativeFillRatio: 32_768,
        executionSourceAmount: 500_000n,
        executionTargetAmount: 450_000_000_000_000_000n,
      };
      next.crossJurisdictionSwaps?.set(baseRoute.orderId, clearingRoute);
      const account = getEntityAccountForWrite(next.accounts, sourceUser);
      if (!account) throw new Error('TEST_CROSS_J_SOURCE_ACCOUNT_REQUIRED');
      account.state.pulls = PersistentAccountStateMap.empty('pulls').updated(
          clearingRoute.sourcePull.pullId,
          {
            pullId: clearingRoute.sourcePull.pullId,
            tokenId: clearingRoute.sourcePull.tokenId,
            amount: clearingRoute.sourcePull.signedAmount,
            fullHash: clearingRoute.sourcePull.fullHash,
            partialRoot: clearingRoute.sourcePull.partialRoot,
            crossJurisdiction: buildCrossJurisdictionPullBinding(clearingRoute, 'source'),
            createdHeight: 0,
            createdTimestamp: 10_000,
          },
      );
      return next;
    };
    const rawClear = {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: baseRoute.orderId, cancelRemainder: true },
    } as const;
    const proposerClear = await applyEntityTx(proposerEnv, buildClearingState(proposerRegistered.newState), rawClear);
    const validatorClear = await applyEntityTx(
      validatorEnv,
      buildClearingState(validatorRegistered.newState),
      rawClear,
    );
    expect(proposerClear.accountTxs).toEqual([]);
    expect(validatorClear.accountTxs).toEqual([]);
    expect(proposerClear.outputs).toEqual([{ entityId: sourceHub, signerId: sourceHubSigner, entityTxs: [] }]);
    expect(validatorClear.outputs).toEqual(proposerClear.outputs);
    const clearingReplica = {
      ...proposerReplica,
      state: proposerClear.newState,
    };
    const clearMaterialization = appendDefaultProposerCrossJMaterializations(proposerEnv, clearingReplica, []);
    expect(clearMaterialization).toHaveLength(1);
    expect(clearMaterialization[0]?.type).toBe('materializeCrossJurisdictionClear');
    const proposerMaterializedClear = await applyEntityTx(
      proposerEnv,
      proposerClear.newState,
      clearMaterialization[0]!,
    );
    const validatorMaterializedClear = await applyEntityTx(
      validatorEnv,
      validatorClear.newState,
      clearMaterialization[0]!,
    );
    expect(validatorMaterializedClear.accountTxs).toEqual(proposerMaterializedClear.accountTxs);
    expect(validatorMaterializedClear.outputs).toEqual(proposerMaterializedClear.outputs);
    expect(validatorMaterializedClear.newState.crossJurisdictionSwaps?.get(baseRoute.orderId)).toEqual(
      proposerMaterializedClear.newState.crossJurisdictionSwaps?.get(baseRoute.orderId),
    );
    const verifiedClose = proposerMaterializedClear.accountTxs?.find(op => op.tx.type === 'cross_pull_close')?.tx;
    if (verifiedClose?.type !== 'cross_pull_close') throw new Error('TEST_CROSS_J_CLOSE_REQUIRED');
    expect(
      verifyHashLadderBinary(
        {
          fullHash: preparedRoute.sourcePull!.fullHash,
          partialRoot: preparedRoute.sourcePull!.partialRoot,
        },
        verifiedClose.data.binary,
      ).fillRatio,
    ).toBe(32_768);

    const delayedProposerState = createEntityFrameCandidateState(proposerRaw.newState);
    const delayedValidatorState = createEntityFrameCandidateState(validatorRaw.newState);
    delayedProposerState.timestamp = 12_000;
    delayedValidatorState.timestamp = 12_000;
    const [delayedProposer, delayedValidator] = await Promise.all([
      applyEntityTx(proposerEnv, delayedProposerState, materialized[0]!),
      applyEntityTx(validatorEnv, delayedValidatorState, materialized[0]!),
    ]);
    const delayedProposerRegistered = await applyEntityTx(proposerEnv, delayedProposer.newState, sourceRegistration);
    const delayedValidatorRegistered = await applyEntityTx(validatorEnv, delayedValidator.newState, sourceRegistration);
    expect(delayedProposerRegistered.newState.crossJurisdictionSwaps?.get(baseRoute.orderId)?.sourcePull).toEqual(
      preparedRoute.sourcePull,
    );
    expect(delayedValidator.outputs).toEqual(delayedProposer.outputs);
    expect(delayedValidatorRegistered.accountTxs).toEqual(delayedProposerRegistered.accountTxs);

    const tamperedRoute = {
      ...preparedRoute,
      targetPull: {
        ...preparedRoute.targetPull!,
        fullHash: secret('ff'),
      },
    };
    const tamperState = createEntityFrameCandidateState(proposerRaw.newState);
    const tampered = await applyEntityTx(proposerEnv, tamperState, {
      type: 'materializeCrossJurisdictionSwap',
      data: { proposerSignerId: sourceHubSigner, route: tamperedRoute },
    });
    expect(tampered.skippedError).toContain('CROSS_J_PREPARED_FULL_HASH_MISMATCH');
    expect(tamperState.crossJurisdictionSwaps?.get(baseRoute.orderId)?.sourcePull).toBeUndefined();

    const exactRetry = await applyEntityTx(proposerEnv, proposerRaw.newState, rawTx);
    expect(exactRetry.outputs).toHaveLength(0);
    expect(exactRetry.newState.crossJurisdictionSwaps?.get(baseRoute.orderId)).toEqual(baseRoute);
    const conflictingIntent = withCanonicalCrossJurisdictionRouteHash({
      ...cloneCrossJurisdictionRoute(baseRoute),
      routeHash: undefined,
      targetSignerId: addr('99'),
    });
    // A user-authored conflict is rejected (skipped), never a runtime halt.
    const rawConflict = await applyEntityTx(proposerEnv, proposerRaw.newState, {
      type: 'prepareCrossJurisdictionSwap',
      data: { route: conflictingIntent },
    });
    expect(rawConflict.skippedError).toContain('CROSS_J_RAW_PREPARE_CONFLICT');
    expect(proposerRaw.newState.crossJurisdictionSwaps?.get(baseRoute.orderId)).toEqual(baseRoute);

    // Regression: a hub must absorb a duplicate raw intent naming a route it
    // has already materialized, and must RE-ANNOUNCE rather than swallow it.
    // The submitter cannot observe the materialization until the account-level
    // offer surfaces, so it resends in good faith. Throwing failed the whole
    // Runtime input and killed the hub process
    // (RUNTIME_ENTITY_INPUT_APPLY_FAILED -> RUNTIME_LOOP_ERROR), taking the mesh
    // with it; but silently dropping the replay was no better, because then the
    // submitter stayed blind and resent every retry window forever. Idempotent
    // here means reproducing the observable outcome of the original
    // materialization, so the retry converges the submitter's view.
    const materializedState = createEntityFrameCandidateState(delayedProposerRegistered.newState);
    expect(materializedState.crossJurisdictionSwaps?.get(baseRoute.orderId)?.sourcePull).toBeDefined();
    const replayAfterMaterialization = await applyEntityTx(proposerEnv, materializedState, rawTx);
    // Emits nothing on purpose. Re-announcing the route here would land a
    // registerCrossJurisdictionSwap in the proposer's next wake, and
    // appendDefaultProposerCrossJMaterializations treats any such wake as a
    // commit phase and skips materialization - with a submitter retrying every
    // few seconds the route then never leaves `intent`.
    expect(replayAfterMaterialization.outputs).toHaveLength(0);
    expect(
      replayAfterMaterialization.newState.crossJurisdictionSwaps?.get(baseRoute.orderId)?.sourcePull,
    ).toEqual(preparedRoute.sourcePull);
    // A different route reusing one orderId is still a real conflict.
    const materializedConflict = await applyEntityTx(
      proposerEnv,
      createEntityFrameCandidateState(delayedProposerRegistered.newState),
      { type: 'prepareCrossJurisdictionSwap', data: { route: conflictingIntent } },
    );
    expect(materializedConflict.skippedError).toContain('CROSS_J_RAW_PREPARE_AFTER_MATERIALIZATION');

    // An authoritative Account dispute may cancel the raw intent after input
    // admission already appended its exact proposer materialization. Both that
    // command and a delayed certified raw retry are strict no-ops; mismatched
    // payloads below remain loud.
    const cancelledIntentState = createEntityFrameCandidateState(proposerRaw.newState);
    const cancelledIntent = cancelledIntentState.crossJurisdictionSwaps!.get(baseRoute.orderId)!;
    cancelledIntentState.crossJurisdictionSwaps!.set(baseRoute.orderId, {
      ...cancelledIntent,
      status: 'cancelled',
      updatedAt: 12_345,
    });
    const materializeAfterCancellation = await applyEntityTx(
      proposerEnv,
      cancelledIntentState,
      materialized[0]!,
    );
    expect(materializeAfterCancellation.outputs).toEqual([]);
    expect(materializeAfterCancellation.newState.crossJurisdictionSwaps
      ?.get(baseRoute.orderId)?.status).toBe('cancelled');
    const rawRetryAfterCancellation = await applyEntityTx(
      proposerEnv,
      materializeAfterCancellation.newState,
      rawTx,
    );
    expect(rawRetryAfterCancellation.outputs).toEqual([]);
    expect(rawRetryAfterCancellation.newState.crossJurisdictionSwaps
      ?.get(baseRoute.orderId)?.status).toBe('cancelled');

    const mismatchedMaterialization = cloneCrossJurisdictionRoute(preparedRoute);
    mismatchedMaterialization.targetSignerId = addr('99');
    const mismatched = await applyEntityTx(proposerEnv, proposerRaw.newState, {
      type: 'materializeCrossJurisdictionSwap',
      data: { proposerSignerId: sourceHubSigner, route: mismatchedMaterialization },
    });
    expect(mismatched.skippedError).toContain('CROSS_J_MATERIALIZE_INTENT_MISMATCH');
  });

  test('hub siblings apply trusted runtime output without Hanko or sequence', async () => {
    const seed = 'cross-j-runtime-output-roundtrip';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Source', 1, '11', '12');
    const targetJ = makeJurisdiction('Target', 8453, '21', '22');
    installJurisdictions(env, sourceJ, targetJ);
    const sourceHubSigner = registerTestSigner(env, seed, '1');
    const targetHubSigner = registerTestSigner(env, seed, '2');
    const sourceHub = generateLazyEntityId([sourceHubSigner], 1n).toLowerCase();
    const targetHub = generateLazyEntityId([targetHubSigner], 1n).toLowerCase();
    const sourceUser = entity('69');
    const targetUser = entity('6a');
    const targetUserSigner = addr('b2');
    const sourceUserSigner = addr('b4');
    env.gossip = {
      getProfiles: () => [
        {
          entityId: sourceUser,
          metadata: { board: { validators: [{ signerId: sourceUserSigner }] } },
        },
        {
          entityId: targetUser,
          metadata: { board: { validators: [{ signerId: targetUserSigner }] } },
        },
      ],
    } as RuntimeReplica['gossip'];
    const sourceHubState = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser);
    const targetHubState = makeState(targetHub, targetHubSigner, targetJ, targetUser);
    sourceHubState.height = 0;
    targetHubState.height = 0;
    sourceHubState.prevFrameHash = 'genesis';
    targetHubState.prevFrameHash = 'genesis';
    const intent = withCanonicalCrossJurisdictionRouteHash({
      orderId: 'cross-j-runtime-output-roundtrip',
      sourceSignerId: addr('b1'),
      sourceHubSignerId: sourceHubSigner,
      targetHubSignerId: targetHubSigner,
      targetSignerId: targetUserSigner,
      source: {
        jurisdiction: jref(sourceJ),
        entityId: sourceUser,
        counterpartyEntityId: sourceHub,
        tokenId: 1,
        amount: 1_000n,
      },
      target: {
        jurisdiction: jref(targetJ),
        entityId: targetHub,
        counterpartyEntityId: targetUser,
        tokenId: 1,
        amount: 900n,
      },
      status: 'intent',
      createdAt: env.state.timestamp,
      updatedAt: env.state.timestamp,
    });
    sourceHubState.crossJurisdictionSwaps?.set(intent.orderId, intent);
    addReplica(env, sourceHubState, sourceHubSigner);
    addReplica(env, targetHubState, targetHubSigner);
    installTestGenesisLineage(env);
    const prepared = buildPreparedCrossJurisdictionRoute(intent, {
      runtimeSeed: seed,
      now: env.state.timestamp,
    });
    const sourceReplica = env.state.eReplicas.get(`${sourceHub}:${sourceHubSigner}`)!;

    const sourceCommit = await applyEntityInput(env, sourceReplica, {
      entityId: sourceHub,
      signerId: sourceHubSigner,
      entityTxs: [
        {
          type: 'materializeCrossJurisdictionSwap',
          data: { proposerSignerId: sourceHubSigner, route: prepared },
        },
      ],
    });
    expect(sourceCommit.outcome.kind).toBe('committed');
    expect(sourceCommit.outputs).toHaveLength(2);
    const localOutput = sourceCommit.outputs.find(output => output.entityId === targetHub)!;
    expect(localOutput.entityId).toBe(targetHub);
    expect(localOutput.entityTxs?.map(tx => tx.type)).toEqual(['runtimeOutput']);
    const runtimeOutput = localOutput.entityTxs?.[0];
    if (runtimeOutput?.type !== 'runtimeOutput') throw new Error('TEST_RUNTIME_OUTPUT_REQUIRED');
    expect(Object.keys(runtimeOutput.data).sort()).toEqual([
      'entityTxs',
      'protocol',
      'sourceEntityId',
      'sourceSignerId',
      'targetEntityId',
    ]);
    expect(runtimeOutput.data.entityTxs.map(tx => tx.type)).toEqual(['registerCrossJurisdictionSwap']);

    const targetReplica = env.state.eReplicas.get(`${targetHub}:${targetHubSigner}`)!;
    const targetCommit = await applyEntityInput(env, targetReplica, localOutput);
    expect(targetCommit.outcome.kind).toBe('committed');
    expect(targetCommit.newState.crossJurisdictionSwaps?.get(intent.orderId)?.routeHash).toBe(intent.routeHash);
    expect(targetCommit.newState.accounts.get(targetUser)?.mempool.map(tx => tx.type)).toEqual(['cross_pull_lock']);
    expect(targetCommit.newState.accounts.get(targetUser)?.pendingFrame).toBeUndefined();
    expect(
      selectCrossJOpeningAccountProposalTxs(
        env,
        targetCommit.newState,
        targetCommit.newState.accounts.get(targetUser)!,
      ),
    ).toBeNull();

    const sourceLocalOutput = sourceCommit.outputs.find(output => output.entityId === sourceHub)!;
    env.state.eReplicas.set(`${sourceHub}:${sourceHubSigner}`, sourceCommit.workingReplica);
    publishTestRuntimeCheckpoint(env);
    const rebasedSourceReplica = env.state.eReplicas.get(`${sourceHub}:${sourceHubSigner}`)!;
    const sourceRegistration = await applyEntityInput(env, rebasedSourceReplica, sourceLocalOutput);
    env.state.eReplicas.set(`${sourceHub}:${sourceHubSigner}`, sourceRegistration.workingReplica);
    env.state.eReplicas.set(`${targetHub}:${targetHubSigner}`, targetCommit.workingReplica);
    expect(
      selectCrossJOpeningAccountProposalTxs(
        env,
        targetCommit.newState,
        targetCommit.newState.accounts.get(targetUser)!,
      ),
    ).not.toBeNull();

    const writableSourceState = createEntityFrameCandidateState(sourceRegistration.newState);
    const writableTargetState = createEntityFrameCandidateState(targetCommit.newState);
    const sourceAccount = getEntityAccountForWrite(writableSourceState.accounts, sourceUser);
    const targetAccount = getEntityAccountForWrite(writableTargetState.accounts, targetUser);
    if (!sourceAccount || !targetAccount) throw new Error('TEST_CROSS_J_WRITABLE_ACCOUNTS_MISSING');
    const laterTargetPull = structuredClone(targetAccount.mempool[0]);
    if (laterTargetPull?.type !== 'cross_pull_lock') throw new Error('TEST_CROSS_J_TARGET_PULL_REQUIRED');
    laterTargetPull.data.route.orderId = `${intent.orderId}-later`;
    const laterSourceTxs = structuredClone(sourceAccount.mempool).map(tx => {
      if (tx.type === 'cross_pull_lock') tx.data.route.orderId = `${intent.orderId}-later`;
      return tx;
    });
    sourceAccount.mempool.push(...laterSourceTxs);
    targetAccount.mempool.push(laterTargetPull);

    // A cross-j opening Account frame carries an on-chain recovery proof.
    // Even when transport could carry many orders, both sibling Accounts must
    // independently pick the same proof-bounded cohort. One order is therefore
    // opened at a time and later orders stay queued.
    const sourceSelected = selectCrossJOpeningAccountProposalTxs(
      env,
      writableSourceState,
      sourceAccount,
    );
    expect(sourceSelected?.map(tx => tx.type === 'cross_pull_lock' && tx.data.route.orderId)).toEqual([intent.orderId]);
    sourceAccount.pendingFrame = {
      ...sourceAccount.currentFrame,
      height: sourceAccount.currentHeight + 1,
      accountTxs: structuredClone(sourceSelected ?? []),
    };
    const selected = selectCrossJOpeningAccountProposalTxs(env, writableTargetState, targetAccount);
    expect(selected?.map(tx => tx.type)).toEqual(['cross_pull_lock']);
    expect(selected?.[0]?.type === 'cross_pull_lock' && selected[0].data.route.orderId).toBe(intent.orderId);
    expect(targetAccount.mempool).toHaveLength(2);
  });

  test('a local sibling\'s typed reject drops the command, never a Runtime halt', async () => {
    // Both hub siblings live in one Runtime: the local drain applies the
    // source hub's register immediately. The target hub has no Account with
    // the target user, a typed reject (CROSS_J_REGISTER_ACCOUNT_MISSING) that
    // a remote sibling gets; locally it threw and halted the Runtime.
    const seed = 'cross-j-local-sibling-reject';
    const run = async (contexts?: Map<string, EntityInfraContext>) => {
      const env = createEmptyEnv(seed);
      env.state.timestamp = 10_000;
      env.quietRuntimeLogs = true;
      const sourceJ = makeJurisdiction('Source', 1, '11', '12');
      const targetJ = makeJurisdiction('Target', 8453, '21', '22');
      installJurisdictions(env, sourceJ, targetJ);
      const sourceHubSigner = registerTestSigner(env, seed, '1');
      const targetHubSigner = registerTestSigner(env, seed, '2');
      const sourceHub = generateLazyEntityId([sourceHubSigner], 1n).toLowerCase();
      const targetHub = generateLazyEntityId([targetHubSigner], 1n).toLowerCase();
      const sourceUser = entity('7b');
      const targetUser = entity('7c');
      const targetUserSigner = addr('c3');
      const sourceUserSigner = addr('c4');
      env.gossip = {
        getProfiles: () => [
          { entityId: sourceUser, metadata: { board: { validators: [{ signerId: sourceUserSigner }] } } },
          { entityId: targetUser, metadata: { board: { validators: [{ signerId: targetUserSigner }] } } },
        ],
      } as RuntimeReplica['gossip'];
      const sourceState = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser);
      const targetState = makeState(targetHub, targetHubSigner, targetJ);
      sourceState.height = 0;
      targetState.height = 0;
      sourceState.prevFrameHash = 'genesis';
      targetState.prevFrameHash = 'genesis';
      const intent = withCanonicalCrossJurisdictionRouteHash({
        orderId: 'cross-j-local-sibling-reject',
        sourceSignerId: sourceUserSigner,
        sourceHubSignerId: sourceHubSigner,
        targetHubSignerId: targetHubSigner,
        targetSignerId: targetUserSigner,
        source: { jurisdiction: jref(sourceJ), entityId: sourceUser, counterpartyEntityId: sourceHub, tokenId: 1, amount: 1_000n },
        target: { jurisdiction: jref(targetJ), entityId: targetHub, counterpartyEntityId: targetUser, tokenId: 1, amount: 900n },
        status: 'intent',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      });
      sourceState.crossJurisdictionSwaps?.set(intent.orderId, intent);
      addReplica(env, sourceState, sourceHubSigner);
      addReplica(env, targetState, targetHubSigner);
      registerVerifiedOwnerRoute(env, sourceUser, sourceUserSigner, env.runtimeId!);
      registerVerifiedOwnerRoute(env, targetUser, targetUserSigner, env.runtimeId!);
      const prepared = buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: seed, now: env.state.timestamp });

      if (contexts) env.infrastructure!.replayEntityContexts = contexts;
      const pass = await applyMergedEntityInputs(env, [{
        entityId: sourceHub,
        signerId: sourceHubSigner,
        entityTxs: [{ type: 'materializeCrossJurisdictionSwap', data: { proposerSignerId: sourceHubSigner, route: prepared } }],
      }], [], { isReplay: contexts !== undefined, routingDeps: makeLocalCrossJRoutingDeps() });

      expect(pass.appliedEntityInputs.map(input => input.entityId)).toEqual([sourceHub]);
      expect(env.state.eReplicas.get(`${sourceHub}:${sourceHubSigner}`)?.state.height).toBeGreaterThan(0);
      const target = env.state.eReplicas.get(`${targetHub}:${targetHubSigner}`)!.state;
      expect(target.height).toBe(0);
      expect(target.crossJurisdictionSwaps?.has(intent.orderId) ?? false).toBe(false);
      // The source leg now waits for a sibling that never comes: it must not wake the Hub on every loop pass.
      expect([...env.state.eReplicas.values()].flatMap(({ state }) => [...state.accounts.values()].flatMap(
        account => account.mempool.map(tx => tx.type)))).toEqual(['cross_pull_lock']);
      expect(collectReplicaMempoolWakeInputs(env)).toEqual({ entityInputs: [], accountInputs: [] });
      return { contexts: pass.entityContexts, digest: buildStorageLiveReplicaMetaCommitment(env).digest };
    };

    // The dropped command leaves no context: a later commit of the same height in this frame records its own.
    const live = await run();
    expect(new Set([...live.contexts.values()].map(context => context.entityId)).size).toBe(1);
    const replay = await run(new Map(live.contexts));
    expect([...replay.contexts.keys()]).toEqual([...live.contexts.keys()]);
    expect(replay.digest).toBe(live.digest);
  });

  test('replay repeats an Account-only retry that proposed nothing, and a lost context still fails the journal', async () => {
    const seed = 'cross-j-account-work-replay';
    const fixture = (unaffordablePayment = false) => {
      const env = createEmptyEnv(seed);
      env.state.timestamp = 10_000;
      env.quietRuntimeLogs = true;
      const sourceJ = makeJurisdiction('Source', 1, '11', '12');
      const targetJ = makeJurisdiction('Target', 8453, '21', '22');
      installJurisdictions(env, sourceJ, targetJ);
      const sourceHubSigner = registerTestSigner(env, seed, '1');
      const targetHubSigner = registerTestSigner(env, seed, '2');
      const sourceHub = generateLazyEntityId([sourceHubSigner], 1n).toLowerCase();
      const targetHub = generateLazyEntityId([targetHubSigner], 1n).toLowerCase();
      const users = [
        { entityId: entity('8b'), signerId: addr('d3') },
        { entityId: entity('8c'), signerId: addr('d4') },
      ] as const;
      const [sourceUser, targetUser] = users;
      env.gossip = {
        getProfiles: () => users.map(({ entityId, signerId }) => ({
          entityId, metadata: { board: { validators: [{ signerId }] } },
        })),
      } as RuntimeReplica['gossip'];
      for (const user of users) registerVerifiedOwnerRoute(env, user.entityId, user.signerId, env.runtimeId!);
      const sourceState = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser.entityId);
      const targetState = makeState(targetHub, targetHubSigner, targetJ, targetUser.entityId);
      const intent = withCanonicalCrossJurisdictionRouteHash({
        orderId: seed,
        sourceSignerId: sourceUser.signerId, sourceHubSignerId: sourceHubSigner,
        targetHubSignerId: targetHubSigner, targetSignerId: targetUser.signerId,
        source: { jurisdiction: jref(sourceJ), entityId: sourceUser.entityId, counterpartyEntityId: sourceHub, tokenId: 1, amount: 1_000n },
        target: { jurisdiction: jref(targetJ), entityId: targetHub, counterpartyEntityId: targetUser.entityId, tokenId: 1, amount: 900n },
        status: 'intent', createdAt: 10_000, updatedAt: 10_000,
      });
      for (const state of [sourceState, targetState]) {
        state.height = 0;
        state.prevFrameHash = 'genesis';
      }
      for (const state of [sourceState, targetState]) state.crossJurisdictionSwaps?.set(intent.orderId, intent);
      if (unaffordablePayment) getTestAccountForWrite(sourceState, sourceUser.entityId).mempool.push({ type: 'direct_payment', data: {
        tokenId: 1, amount: 10n ** 40n, route: [sourceUser.entityId], deliveryMode: 'direct',
        fromEntityId: sourceHub, toEntityId: sourceUser.entityId,
      } });
      addReplica(env, sourceState, sourceHubSigner);
      addReplica(env, targetState, targetHubSigner);
      const chat = (entityId: string, signerId: string): RoutedEntityInput => ({ entityId, signerId, entityTxs: [{
        type: 'chatMessage', data: { message: 'unrelated work of one Hub', timestamp: 10_000 },
      }] });
      const ownWork = chat(sourceHub, sourceHubSigner);
      const input: RoutedEntityInput = unaffordablePayment ? chat(targetHub, targetHubSigner) : { entityId: sourceHub, signerId: sourceHubSigner, entityTxs: [{
        type: 'materializeCrossJurisdictionSwap',
        data: { proposerSignerId: sourceHubSigner, route: buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: seed, now: 10_000 }) },
      }] };
      const heights = () => [...env.state.eReplicas.values()].map(replica => replica.state.height);
      return { env, input, ownWork, heights, digest: () => buildStorageLiveReplicaMetaCommitment(env).digest };
    };
    type Fixture = ReturnType<typeof fixture>;
    const apply = (side: Fixture, contexts?: Map<string, EntityInfraContext>, more: RoutedEntityInput[] = []) => {
      if (contexts) side.env.infrastructure!.replayEntityContexts = contexts;
      return applyMergedEntityInputs(side.env, [side.input, ...more], [], {
        isReplay: contexts !== undefined, routingDeps: makeLocalCrossJRoutingDeps(),
      });
    };

    // The retry commits a frame of its own on each Hub, and its context is in the WAL.
    const [live, replay, damaged] = [fixture(), fixture(), fixture()];
    const committed = await apply(live);
    expect(live.heights()).toEqual([3, 2]);
    await apply(replay, new Map(committed.entityContexts));
    expect(replay.digest()).toBe(live.digest());

    // Here the sibling Hub's commit retries a source Account whose only payment is unaffordable: nothing is proposed.
    const [waiting, waitingReplay] = [fixture(true), fixture(true)];
    const waited = await apply(waiting);
    expect(waited.localCrossJurisdictionEventTrace.map(event => event.entityTxs)).toEqual([[]]);
    expect(waiting.heights()).toEqual([0, 1]);
    const repeated = await apply(waitingReplay, new Map(waited.entityContexts));
    expect([...repeated.entityContexts.keys()]).toEqual([...waited.entityContexts.keys()]);
    expect(waitingReplay.digest()).toBe(waiting.digest());

    // With work of its own in the same Runtime frame, the source Hub gives up that first retry and then commits
    // the same height. Replay must give the first retry its own context, never the later one.
    const [busy, busyReplay] = [fixture(true), fixture(true)];
    const worked = await apply(busy, undefined, [busy.ownWork]);
    expect(worked.localCrossJurisdictionEventTrace[0]).toMatchObject({ entityId: busy.ownWork.entityId, entityTxs: [] });
    expect([...worked.entityContexts.keys()]).toContain(`${busy.ownWork.entityId}:${busy.ownWork.signerId}:1`.toLowerCase());
    await apply(busyReplay, new Map(worked.entityContexts), [busyReplay.ownWork]);
    expect(busyReplay.digest()).toBe(busy.digest());

    // A context that a committed frame left in the WAL, and that is lost since, still fails the journal.
    const lostKey = [...committed.entityContexts].find(([, context]) => context.height === 3)![0];
    const lost = new Map([...committed.entityContexts].filter(([key]) => key !== lostKey));
    const result = await apply(damaged, lost);
    expect(() => verifyRecoveryJournalFrame(damaged.env, {
      entityContexts: lost, replicaMetaDigest: live.digest(), materializedState: false,
      runtimeInput: { runtimeTxs: [], entityInputs: [damaged.input] },
    } as unknown as PersistedFrameJournal, 1, {
      ...result, appliedRuntimeInput: { runtimeTxs: [], entityInputs: result.appliedEntityInputs },
    } as unknown as Parameters<typeof verifyRecoveryJournalFrame>[3], { count: 0, digest: '' } as never))
      .toThrow('RECOVERY_JOURNAL_ENTITY_CONTEXTS_MISMATCH');
  });

  test('hub sibling cascade commits both Entity frames in one Runtime input pass', async () => {
    const seed = 'cross-j-runtime-same-frame-cascade';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Source', 1, '11', '12');
    const targetJ = makeJurisdiction('Target', 8453, '21', '22');
    installJurisdictions(env, sourceJ, targetJ);
    const sourceHubSigner = registerTestSigner(env, seed, '1');
    const targetHubSigner = registerTestSigner(env, seed, '2');
    const sourceHub = generateLazyEntityId([sourceHubSigner], 1n).toLowerCase();
    const targetHub = generateLazyEntityId([targetHubSigner], 1n).toLowerCase();
    const sourceUser = entity('6b');
    const targetUser = entity('6c');
    const targetUserSigner = addr('b3');
    const sourceUserSigner = addr('b4');
    env.gossip = {
      getProfiles: () => [
        {
          entityId: sourceUser,
          metadata: { board: { validators: [{ signerId: sourceUserSigner }] } },
        },
        {
          entityId: targetUser,
          metadata: { board: { validators: [{ signerId: targetUserSigner }] } },
        },
      ],
    } as RuntimeReplica['gossip'];
    const sourceState = makeState(sourceHub, sourceHubSigner, sourceJ, sourceUser);
    const targetState = makeState(targetHub, targetHubSigner, targetJ, targetUser);
    // This fixture starts from a locally trusted genesis, not from an
    // unpersisted synthetic H1. The first certified link must therefore be H1
    // with parent `genesis`; otherwise the lineage gate correctly rejects it.
    sourceState.height = 0;
    targetState.height = 0;
    sourceState.prevFrameHash = 'genesis';
    targetState.prevFrameHash = 'genesis';
    const intent = withCanonicalCrossJurisdictionRouteHash({
      orderId: 'cross-j-runtime-same-frame-cascade',
      sourceSignerId: sourceUserSigner,
      sourceHubSignerId: sourceHubSigner,
      targetHubSignerId: targetHubSigner,
      targetSignerId: targetUserSigner,
      source: {
        jurisdiction: jref(sourceJ),
        entityId: sourceUser,
        counterpartyEntityId: sourceHub,
        tokenId: 1,
        amount: 1_000n,
      },
      target: {
        jurisdiction: jref(targetJ),
        entityId: targetHub,
        counterpartyEntityId: targetUser,
        tokenId: 1,
        amount: 900n,
      },
      status: 'intent',
      createdAt: env.state.timestamp,
      updatedAt: env.state.timestamp,
    });
    sourceState.crossJurisdictionSwaps?.set(intent.orderId, intent);
    addReplica(env, sourceState, sourceHubSigner);
    addReplica(env, targetState, targetHubSigner);
    registerVerifiedOwnerRoute(env, sourceUser, sourceUserSigner, env.runtimeId!);
    registerVerifiedOwnerRoute(env, targetUser, targetUserSigner, env.runtimeId!);
    const prepared = buildPreparedCrossJurisdictionRoute(intent, {
      runtimeSeed: seed,
      now: env.state.timestamp,
    });
    const sourceHeight = sourceState.height;
    const targetHeight = targetState.height;

    const sourceInput: EntityInput = {
      entityId: sourceHub,
      signerId: sourceHubSigner,
      entityTxs: [
        {
          type: 'materializeCrossJurisdictionSwap',
          data: { proposerSignerId: sourceHubSigner, route: prepared },
        },
      ],
    };
    const reverseIntent = withCanonicalCrossJurisdictionRouteHash({
      ...cloneCrossJurisdictionRoute(intent),
      routeHash: '',
      orderId: 'cross-j-runtime-same-frame-cascade-reverse',
      sourceSignerId: targetUserSigner,
      sourceHubSignerId: targetHubSigner,
      targetHubSignerId: sourceHubSigner,
      targetSignerId: sourceUserSigner,
      source: {
        jurisdiction: jref(targetJ),
        entityId: targetUser,
        counterpartyEntityId: targetHub,
        tokenId: 1,
        amount: 900n,
      },
      target: {
        jurisdiction: jref(sourceJ),
        entityId: sourceHub,
        counterpartyEntityId: sourceUser,
        tokenId: 1,
        amount: 1_000n,
      },
    });
    const secondForwardIntent = withCanonicalCrossJurisdictionRouteHash({
      ...cloneCrossJurisdictionRoute(intent),
      routeHash: '',
      orderId: 'cross-j-runtime-same-frame-cascade-forward-2',
    });
    const reversePrepared = buildPreparedCrossJurisdictionRoute(reverseIntent, {
      runtimeSeed: seed,
      now: env.state.timestamp,
    });
    const reverseInput: EntityInput = {
      entityId: targetHub,
      signerId: targetHubSigner,
      entityTxs: [
        {
          type: 'materializeCrossJurisdictionSwap',
          data: { proposerSignerId: targetHubSigner, route: reversePrepared },
        },
      ],
    };

    const saturatedEnv = createEmptyEnv(`${seed}-saturated-local-event`);
    saturatedEnv.state.timestamp = env.state.timestamp;
    saturatedEnv.quietRuntimeLogs = true;
    installJurisdictions(saturatedEnv, sourceJ, targetJ);
    registerTestSigner(saturatedEnv, seed, '1');
    registerTestSigner(saturatedEnv, seed, '2');
    saturatedEnv.gossip = env.gossip;
    registerVerifiedOwnerRoute(saturatedEnv, sourceUser, sourceUserSigner, saturatedEnv.runtimeId!);
    registerVerifiedOwnerRoute(saturatedEnv, targetUser, targetUserSigner, saturatedEnv.runtimeId!);
    saturatedEnv.state.eReplicas = new Map(
      [...env.state.eReplicas].map(([key, replica]) => [key, forkEntityReplicaForInput(replica)]),
    );
    provisionTestEntityEncryptionKey(saturatedEnv, sourceHub);
    provisionTestEntityEncryptionKey(saturatedEnv, targetHub);
    const saturatedTarget = saturatedEnv.state.eReplicas.get(`${targetHub}:${targetHubSigner}`)!;
    saturatedTarget.mempool = Array.from({ length: LIMITS.MEMPOOL_SIZE }, () => ({
      type: 'chatMessage' as const,
      data: { message: 'fills external target mempool', timestamp: saturatedEnv.state.timestamp },
    }));

    const saturated = await applyMergedEntityInputs(saturatedEnv, [sourceInput], [], {
      isReplay: false,
      routingDeps: makeLocalCrossJRoutingDeps(),
    });
    expect(saturated.appliedEntityInputs.map(input => input.entityId)).toEqual([sourceHub]);
    const committedSaturatedTarget = saturatedEnv.state.eReplicas.get(`${targetHub}:${targetHubSigner}`)!.state;
    // Runtime-private account-work causally adds H+1 after registration. The
    // saturated Entity mempool cannot suppress this already committed work.
    expect(committedSaturatedTarget.height).toBe(targetHeight + 2);
    expect(committedSaturatedTarget.crossJurisdictionSwaps?.get(intent.orderId)?.routeHash).toBe(intent.routeHash);
    expect(saturatedEnv.state.eReplicas.get(`${targetHub}:${targetHubSigner}`)?.mempool).toHaveLength(LIMITS.MEMPOOL_SIZE);

    const sourceReplicaKey = `${sourceHub}:${sourceHubSigner}`;
    const targetReplicaKey = `${targetHub}:${targetHubSigner}`;
    const writableSourceReplica = forkEntityReplicaForInput(env.state.eReplicas.get(sourceReplicaKey)!);
    const writableTargetReplica = forkEntityReplicaForInput(env.state.eReplicas.get(targetReplicaKey)!);
    writableSourceReplica.state = createEntityFrameCandidateState(writableSourceReplica.state);
    writableTargetReplica.state = createEntityFrameCandidateState(writableTargetReplica.state);
    writableSourceReplica.state.crossJurisdictionSwaps?.set(secondForwardIntent.orderId, secondForwardIntent);
    writableTargetReplica.state.crossJurisdictionSwaps?.set(reverseIntent.orderId, reverseIntent);
    env.state.eReplicas.set(sourceReplicaKey, writableSourceReplica);
    env.state.eReplicas.set(targetReplicaKey, writableTargetReplica);
    expect(resolveEntityProposerId(env, sourceUser, 'cross-j-cascade-fixture')).toBe(sourceUserSigner);
    expect(resolveEntityProposerId(env, targetUser, 'cross-j-cascade-fixture')).toBe(targetUserSigner);
    const pass = await applyMergedEntityInputs(env, [sourceInput, reverseInput], [], {
      isReplay: false,
      routingDeps: makeLocalCrossJRoutingDeps(),
    });

    expect(env.state.eReplicas.get(`${sourceHub}:${sourceHubSigner}`)?.state.height).toBe(sourceHeight + 4);
    expect(env.state.eReplicas.get(`${targetHub}:${targetHubSigner}`)?.state.height).toBe(targetHeight + 4);
    expect(
      env.state.eReplicas.get(`${targetHub}:${targetHubSigner}`)?.state.crossJurisdictionSwaps?.get(intent.orderId)
        ?.routeHash,
    ).toBe(intent.routeHash);
    expect(pass.appliedEntityInputs.map(input => input.entityId)).toEqual([sourceHub, targetHub]);
    expect(pass.localCrossJurisdictionEventTrace.map(input => input.entityId)).toEqual([
      sourceHub,
      targetHub,
      sourceHub,
      targetHub,
      targetHub,
      sourceHub,
    ]);
    expect(
      pass.localCrossJurisdictionEventTrace.map(input =>
        input.entityTxs[0]?.type === 'runtimeOutput' ? input.entityTxs[0].data.entityTxs.length : 0,
      ),
      ).toEqual([2, 2, 0, 0, 1, 1]);
    const crossJOrderIds = (txs: readonly AccountTx[]): string[] =>
      txs.flatMap(tx => {
        if (tx.type === 'cross_pull_lock') return [tx.data.route.orderId];
        return [];
      });
    const firstAccountFrameOrderIds = new Set([intent.orderId]);
    const queuedAccountFrameOrderIds = new Set([
      secondForwardIntent.orderId,
      reverseIntent.orderId,
    ]);
    const sourceRegisteredAccount = env.state.eReplicas
      .get(`${sourceHub}:${sourceHubSigner}`)!
      .state.accounts.get(sourceUser)!;
    const targetRegisteredAccount = env.state.eReplicas
      .get(`${targetHub}:${targetHubSigner}`)!
      .state.accounts.get(targetUser)!;
    expect(sourceRegisteredAccount.pendingFrame?.height).toBe(1);
    expect(targetRegisteredAccount.pendingFrame?.height).toBe(1);
    expect(new Set(crossJOrderIds(sourceRegisteredAccount.pendingFrame?.accountTxs ?? [])))
      .toEqual(firstAccountFrameOrderIds);
    expect(new Set(crossJOrderIds(targetRegisteredAccount.pendingFrame?.accountTxs ?? [])))
      .toEqual(firstAccountFrameOrderIds);
    expect(new Set(crossJOrderIds(sourceRegisteredAccount.mempool))).toEqual(queuedAccountFrameOrderIds);
    expect(new Set(crossJOrderIds(targetRegisteredAccount.mempool))).toEqual(queuedAccountFrameOrderIds);
    expect(
      pass.entityOutbox
        .map(output => ({
          entityId: output.entityId,
          txTypes: output.entityTxs?.map(tx => tx.type) ?? [],
        }))
        .sort((left, right) => left.entityId.localeCompare(right.entityId)),
    ).toEqual(
      [
        {
          entityId: sourceUser,
          txTypes: ['accountInput'],
        },
        {
          entityId: targetUser,
          txTypes: ['accountInput'],
        },
      ].sort((left, right) => left.entityId.localeCompare(right.entityId)),
    );
  });
});
