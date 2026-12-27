import { describe, expect, test } from 'bun:test';
import { createEmptyEnv } from '../../../runtime.ts';
import { keccak256, toUtf8Bytes } from 'ethers';
import cancelAckVector from '../../../../rscore/fixtures/native-cross-cancel-ack-v1.json';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { validateDeliverableEntityInput } from '../../../runtime/delivery/topology/routing-validation';

import { routeInboundP2PEntityInput, resolveRuntimeIdForEntity } from '../../../runtime/delivery/topology/entity-routing';
import {
  buildPendingNetworkOutputs,
  buildRouteOutputKey,
  carriesEntityCommitNotification,
  dispatchEntityOutputs as dispatchEntityOutputsRaw,
  mergeRoutedEntityOutput,
  planEntityOutputs,
  sendEntityInputWithRouting as sendEntityInputWithRoutingRaw,
} from '../../../runtime/delivery/topology/output-routing';
import { deliveryAccepted, deliveryDeferred, deliveryFailure } from '../../../protocol/payments/delivery-result';
import { LIMITS } from '../../../config/constants';
import { generateLazyEntityId } from '../../../entity/factory';
import type { DeliverableEntityInput, RuntimeReplica, RoutedEntityInput, RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import type { EntityLeaderTimeoutVote } from '../../../entity/types';
import { deriveSignerAddressSync, signDigest } from '../../../account/crypto';
import type { Profile } from '../../../entity/profile';
import { computeProfileRouteHash } from '../../../entity/profile/profile-signing';

const withRuntimeOwner = (env: RuntimeReplica): RuntimeReplica => {
  const seed = `runtime-output-routing:${String(env.runtimeId || 'anonymous')}`;
  env.runtimeSeed = seed;
  env.runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  return env;
};

const dispatchEntityOutputs: typeof dispatchEntityOutputsRaw = (env, outputs, deps) =>
  dispatchEntityOutputsRaw(withRuntimeOwner(env), outputs, deps);

const sendEntityInputWithRouting: typeof sendEntityInputWithRoutingRaw = (env, input, deps) =>
  sendEntityInputWithRoutingRaw(withRuntimeOwner(env), input, deps);

const runtimeId = (byte: string): string => `0x${byte.repeat(20)}`;
const entityId = (byte: string): string => `0x${byte.repeat(32)}`;

const frameParentHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
const testFrameHash = (value: string): string => keccak256(toUtf8Bytes(value));

const emptyEntityContext = (
  targetEntityId: string,
  proposerSignerId: string,
  height: number,
  parentFrameHash: string,
) => ({
  version: 1 as const,
  proposerReplicaId: `${targetEntityId}:${proposerSignerId}`,
  entityId: targetEntityId,
  proposerSignerId,
  parentFrameHash,
  height,
  gossipProfiles: [],
  peerAssertions: [],
  htlc: { version: 1 as const, entries: [], originated: [] },
});

const signedRouteProfile = (
  targetEntityId: string,
  targetRuntimeId: string,
  signingSeed: string,
): Profile => {
  const signerId = deriveSignerAddressSync(signingSeed, '1').toLowerCase();
  const unsigned: Profile = {
    entityId: targetEntityId,
    entityEncryptionPublicKey: `0x${'12'.repeat(32)}`,
    name: 'route authority', avatar: '', bio: '', website: '', lastUpdated: 1,
    runtimeId: targetRuntimeId,
    runtimeEncPubKey: `0x${'13'.repeat(32)}`,
    publicAccounts: [], wsUrl: null, relays: [],
    metadata: { isHub: false, routingFeePPM: 0, baseFee: 0n },
    accounts: [],
  };
  return {
    ...unsigned,
    runtimeSignature: signDigest(signingSeed, '1', computeProfileRouteHash(unsigned)),
  };
};

const gossipProfiles = (profiles: readonly Profile[]) => ({
  getProfiles: () => [...profiles],
  getProfile: (targetEntityId: string) => profiles.find(profile => profile.entityId === targetEntityId),
});

const timeoutVote = (voterId: string, signature: string): EntityLeaderTimeoutVote => ({
  entityId: entityId('75'),
  targetHeight: 7,
  previousFrameHash: `0x${'cd'.repeat(32)}`,
  fromView: 1,
  toView: 2,
  previousLeaderId: runtimeId('76'),
  nextLeaderId: runtimeId('77'),
  voterId,
  signature,
});

const committedOutput = (
  targetRuntimeId: string,
  targetEntityId: string,
  targetSignerId: string,
  height: number,
  hash: string,
  signature: string,
): DeliverableEntityInput => {
  const frameHash = testFrameHash(hash);
  return {
    runtimeId: targetRuntimeId,
    entityId: targetEntityId,
    signerId: targetSignerId,
    entityTxs: [],
    proposedFrame: {
      height,
      timestamp: height,
      hash: frameHash,
      parentFrameHash: frameParentHash(height - 1),
      stateRoot: `0x${'11'.repeat(32)}`,
      authorityRoot: `0x${'22'.repeat(32)}`,
      txs: [],
      events: [],
      entityContext: emptyEntityContext(
        targetEntityId,
        targetSignerId,
        height,
        frameParentHash(height - 1),
      ),
      leader: { proposerSignerId: targetSignerId, view: 0 },
      hashesToSign: [{ hash: frameHash, type: 'entityFrame', context: `entity-frame:${height}` }],
      collectedSigs: new Map([[targetSignerId, [signature]]]),
      hankos: [`0xhanko-${signature}`],
    } as never,
  };
};

const proposalOutput = (
  targetRuntimeId: string,
  targetEntityId: string,
  targetSignerId: string,
  height: number,
  hash: string,
  signature: string,
): DeliverableEntityInput => {
  const committed = committedOutput(
    targetRuntimeId,
    targetEntityId,
    targetSignerId,
    height,
    hash,
    signature,
  );
  const { hankos: _hankos, ...proposedFrame } = committed.proposedFrame!;
  return { ...committed, proposedFrame };
};

const dispatchFrameOutputs = (outputs: DeliverableEntityInput[]): DeliverableEntityInput[] => {
  const targetRuntimeId = outputs[0]?.runtimeId;
  if (!targetRuntimeId) throw new Error('TEST_COMMIT_TARGET_RUNTIME_MISSING');
  const delivered: DeliverableEntityInput[] = [];
  const env = createEmptyEnv('dispatch-frame-outputs');
  env.runtimeId = runtimeId('10');
  env.state.height = 25;
  env.state.timestamp = 2_500;
  env.infrastructure!.directEntityInputsDispatch = (_runtimeId, envelope) => {
    delivered.push(...envelope.entityInputs);
    return deliveryAccepted('ROUTE_DIRECT_DELIVERED');
  };
  dispatchEntityOutputs(env, outputs.map(output => ({
    output: {
      ...output,
      sourceRuntimeFrame: output.sourceRuntimeFrame ?? { height: env.state.height, timestamp: env.state.timestamp },
    },
    targetRuntimeId,
  })), {
    ensureRuntimeInfrastructure: target => target.infrastructure!,
    getP2P: () => null,
    enqueueRuntimeInputs: () => {},
    hasLocalSignerForEntity: () => false,
    hasLocalSignerForEntitySigner: () => false,
    resolveSoleLocalSignerForEntity: () => null,
    resolveRuntimeIdForEntity: () => targetRuntimeId,
    resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
  });
  return delivered;
};

describe('runtime output routing', () => {
  test('captured ACK and complete cross-J pair dispatch in committed unit order', () => {
    const captured = cancelAckVector.rowsBase64.map(row =>
      validateDeliverableEntityInput(decodeBuffer(Buffer.from(row, 'base64'))),
    );
    for (const order of [
      [0, 1, 2],
      [1, 2, 0],
    ]) {
      const outputs = order.map(index => captured[index]!);
      const before = outputs.map(output => encodeBuffer(output));
      const expected = outputs.map(({ sourceRuntimeFrame: _frame, ...input }) => input);
      expect(dispatchFrameOutputs(outputs)).toEqual(expected);
      expect(outputs.map(output => encodeBuffer(output))).toEqual(before);
    }
  });

  test('retained same-lane outputs keep their distinct committed Runtime frame envelopes', () => {
    const outputs = [14, 15].map((height): DeliverableEntityInput => ({
      runtimeId: runtimeId('81'),
      entityId: entityId('82'),
      signerId: runtimeId('83'),
      sourceRuntimeFrame: { height, timestamp: height * 100 },
      entityTxs: [{ type: 'chatMessage', data: { message: `committed-${height}`, timestamp: height * 100 } }],
    }));
    expect(dispatchFrameOutputs(outputs)).toHaveLength(2);
  });

  test('batches same-lane runtime outputs inside one authenticated wrapper', () => {
    const targetRuntimeId = runtimeId('81');
    const targetEntityId = entityId('82');
    const targetSignerId = runtimeId('83');
    const sourceEntityId = entityId('84');
    const sourceSignerId = runtimeId('85');
    const output = (marker: string): DeliverableEntityInput => ({
      runtimeId: targetRuntimeId,
      entityId: targetEntityId,
      signerId: targetSignerId,
      entityTxs: [{
        type: 'runtimeOutput',
        data: {
          protocol: 'cross-j',
          sourceEntityId,
          sourceSignerId,
          targetEntityId,
          entityTxs: [{ type: 'crossJurisdictionFillNotice', data: { marker } } as never],
        },
      }],
    });

    const delivered = dispatchFrameOutputs([output('first'), output('second')]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.entityTxs).toHaveLength(1);
    const wrapper = delivered[0]?.entityTxs?.[0];
    expect(wrapper?.type).toBe('runtimeOutput');
    if (wrapper?.type !== 'runtimeOutput') throw new Error('TEST_RUNTIME_OUTPUT_WRAPPER_MISSING');
    expect(wrapper.data.entityTxs.map(tx => (tx.data as { marker: string }).marker))
      .toEqual(['first', 'second']);
  });

  test('retains a raw Account output unrouted when it has no target runtime route', () => {
    const sourceEntityId = entityId('a4');
    const targetEntityId = entityId('a5');
    const targetSignerId = runtimeId('a6');
    const output: RoutedEntityInput = {
      entityId: targetEntityId,
      signerId: targetSignerId,
      entityTxs: [{
        type: 'accountInput',
        data: {
          kind: 'ack',
          fromEntityId: sourceEntityId,
          toEntityId: targetEntityId,
          ack: { height: 1, frameHash: `0x${'a8'.repeat(32)}`, frameHanko: '0x01' },
        },
      }],
    };
    const env = {
      runtimeId: runtimeId('a3'),
      state: {
  timestamp: 1,
      },
      infrastructure: {},
      gossip: { getProfiles: () => [] },
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;

    const plan = planEntityOutputs(env, [output], {
      ensureRuntimeInfrastructure: target => target.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => null,
      resolveRuntimeIdForCrossJurisdictionEntity: () => null,
    });
    expect(plan.remoteOutputs).toEqual([]);
    expect(plan.localOutputs).toEqual([]);
    expect(plan.orderedOutputs).toHaveLength(1);
    expect(plan.orderedOutputs[0]?.runtimeId).toBeUndefined();
  });

  test('sendEntityInputWithRouting returns deferred for unrouted output without polluting committed WAL outbox', () => {
    const sourceEntityId = entityId('a4');
    const targetEntityId = entityId('a5');
    const targetSignerId = runtimeId('a6');
    const output: RoutedEntityInput = {
      entityId: targetEntityId,
      signerId: targetSignerId,
      sourceRuntimeFrame: { height: 1, timestamp: 10 },
      entityTxs: [{
        type: 'runtimeOutput',
        data: {
          protocol: 'cross-j',
          sourceEntityId,
          sourceSignerId: runtimeId('a7'),
          targetEntityId,
          entityTxs: [{ type: 'crossJurisdictionFillNotice', data: { orderId: 'direct-unrouted', fillSeq: 1 } }],
        },
      } as any],
    };
    const env = {
      runtimeId: runtimeId('a3'),
      state: { height: 1, timestamp: 10, eReplicas: new Map() },
      infrastructure: { entityInputsReady: true },
      gossip: { getProfiles: () => [] },
      pendingNetworkOutputs: [],
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const deps = {
      ensureRuntimeInfrastructure: (target: RuntimeReplica) => target.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => null,
      resolveRuntimeIdForCrossJurisdictionEntity: () => null,
    };
    const first = sendEntityInputWithRouting(env, output, deps);
    const second = sendEntityInputWithRouting(env, output, deps);
    expect(first.delivery.outcome).toBe('deferred');
    expect(second.delivery.outcome).toBe('deferred');
    expect(env.pendingNetworkOutputs).toEqual([]);

    // Active recovery backup barrier must also fail closed on direct unrouted sends.
    env.infrastructure!.recoveryBackupBarrier = async () => {};
    expect(() => sendEntityInputWithRouting(env, output, deps)).toThrow(
      'DIRECT_NETWORK_SEND_REQUIRES_COMMITTED_RECOVERY_BACKUP',
    );
  });

  test('uses existing proposal identity to distinguish transport envelopes', () => {
    const base = {
      entityId: entityId('10'),
      signerId: runtimeId('11'),
      entityTxs: [],
    } satisfies RoutedEntityInput;
    const first = {
      ...base,
      proposedFrame: {
        height: 1,
        timestamp: 1,
        hash: '0xaaa',
        hashesToSign: [{ hash: '0xaaa', type: 'entityFrame', context: 'entity-frame:1' }],
        txs: [],
        leader: { proposerSignerId: runtimeId('11'), view: 0 },
      },
    } as RoutedEntityInput;
    const second = {
      ...base,
      proposedFrame: {
        height: 1,
        timestamp: 1,
        hash: '0xbbb',
        hashesToSign: [{ hash: '0xbbb', type: 'entityFrame', context: 'entity-frame:1' }],
        txs: [],
        leader: { proposerSignerId: runtimeId('11'), view: 0 },
      },
    } as RoutedEntityInput;
    const nextHeightSameHash = {
      ...base,
      proposedFrame: {
        height: 2,
        timestamp: 2,
        hash: '0xaaa',
        hashesToSign: [{ hash: '0xaaa', type: 'entityFrame', context: 'entity-frame:2' }],
        txs: [],
        leader: { proposerSignerId: runtimeId('11'), view: 0 },
      },
    } as RoutedEntityInput;

    expect(buildRouteOutputKey(first)).not.toBe(buildRouteOutputKey(second));
    expect(buildRouteOutputKey(first)).not.toBe(buildRouteOutputKey(nextHeightSameHash));
  });

  test('keeps distinct leader-timeout votes in their accepted route order', () => {
    const base = {
      runtimeId: runtimeId('74'),
      entityId: entityId('75'),
      signerId: runtimeId('77'),
      entityTxs: [],
    } satisfies RoutedEntityInput;
    const first = { ...base, leaderTimeoutVote: timeoutVote(runtimeId('78'), '0xsig-a') };
    const second = { ...base, leaderTimeoutVote: timeoutVote(runtimeId('79'), '0xsig-b') };

    expect(buildRouteOutputKey(first)).not.toBe(buildRouteOutputKey(second));
    expect(buildPendingNetworkOutputs([first, second])).toHaveLength(2);
    expect(buildPendingNetworkOutputs([second, first]).map(buildRouteOutputKey)).toEqual(
      [buildRouteOutputKey(second), buildRouteOutputKey(first)],
    );
    const deliveredForward = dispatchFrameOutputs([first, second] as DeliverableEntityInput[]);
    const deliveredReverse = dispatchFrameOutputs([second, first] as DeliverableEntityInput[]);
    expect(deliveredForward).toHaveLength(2);
    expect(deliveredForward.map(buildRouteOutputKey)).toEqual(
      [buildRouteOutputKey(first), buildRouteOutputKey(second)],
    );
    expect(deliveredReverse.map(buildRouteOutputKey)).toEqual(
      [buildRouteOutputKey(second), buildRouteOutputKey(first)],
    );
  });

  test('accepts only exact duplicate precommit bundles and rejects arrival-order equivocation', () => {
    const base = {
      runtimeId: runtimeId('7a'),
      entityId: entityId('7b'),
      signerId: runtimeId('7c'),
      entityTxs: [],
    } satisfies RoutedEntityInput;
    const voter = runtimeId('7d');
    const output = (signature: string): RoutedEntityInput => ({
      ...base,
      hashPrecommitFrame: { height: 7, frameHash: '0xframe-7' },
      hashPrecommits: new Map([[voter, [signature]]]),
    });

    const exact = mergeRoutedEntityOutput(output('0xsig-a'), output('0xsig-a'));
    expect(exact.hashPrecommits).toEqual(new Map([[voter, ['0xsig-a']]]));
    for (const [left, right] of [
      [output('0xsig-a'), output('0xsig-b')],
      [output('0xsig-b'), output('0xsig-a')],
    ] as const) {
      const before = structuredClone(left.hashPrecommits);
      expect(() => mergeRoutedEntityOutput(left, right)).toThrow('ROUTE_PRECOMMIT_EQUIVOCATION');
      expect(left.hashPrecommits).toEqual(before);
    }
    const caseDuplicate = output('0xsig-a');
    caseDuplicate.hashPrecommits?.set(`0x${voter.slice(2).toUpperCase()}`, ['0xsig-a']);
    expect(() => mergeRoutedEntityOutput(output('0xsig-a'), caseDuplicate))
      .toThrow('ROUTE_PRECOMMIT_DUPLICATE_SIGNER');
  });

  test('rebinds a durable output to the entity current runtime instead of creating a poison loop', () => {
    const persistedRuntimeId = runtimeId('15');
    const resolvedRuntimeId = runtimeId('16');
    const warnings: string[] = [];
    const output = {
      runtimeId: persistedRuntimeId,
      entityId: entityId('17'),
      signerId: runtimeId('18'),
      entityTxs: [],
    } satisfies RoutedEntityInput;
    const env = {
      runtimeId: runtimeId('19'),
      warn: (_scope: string, code: string) => warnings.push(code),
    } as unknown as RuntimeReplica;

    const planned = planEntityOutputs(env, [output], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure ??= {},
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => deliveryAccepted('TEST_DELIVERED'),
        getVerifiedRuntimeRoute: () => ({ runtimeId: resolvedRuntimeId, lastUpdated: 2 }),
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => resolvedRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => resolvedRuntimeId,
    });

    expect(planned.remoteOutputs[0]?.targetRuntimeId).toBe(resolvedRuntimeId);
    expect(planned.remoteOutputs[0]?.output.runtimeId).toBe(resolvedRuntimeId);
    expect(warnings).toEqual(['ROUTE_TARGET_RUNTIME_REBOUND']);
  });

  test('records first verified runtime binding without reporting a route rebound', () => {
    const resolvedRuntimeId = runtimeId('16');
    const info: string[] = [];
    const warnings: string[] = [];
    const output = {
      entityId: entityId('17'),
      signerId: runtimeId('18'),
      entityTxs: [],
    } satisfies RoutedEntityInput;
    const env = {
      runtimeId: runtimeId('19'),
      info: (_scope: string, code: string) => info.push(code),
      warn: (_scope: string, code: string) => warnings.push(code),
    } as unknown as RuntimeReplica;

    const planned = planEntityOutputs(env, [output], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure ??= {},
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => deliveryAccepted('TEST_DELIVERED'),
        getVerifiedRuntimeRoute: () => ({ runtimeId: resolvedRuntimeId, lastUpdated: 2 }),
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => resolvedRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => resolvedRuntimeId,
    });

    expect(planned.remoteOutputs[0]?.targetRuntimeId).toBe(resolvedRuntimeId);
    expect(planned.remoteOutputs[0]?.output.runtimeId).toBe(resolvedRuntimeId);
    expect(info).toEqual(['ROUTE_TARGET_RUNTIME_BOUND']);
    expect(warnings).toEqual([]);
  });

  test('verified profile route supersedes matching stale durable and cached routes', () => {
    const staleRuntimeId = runtimeId('1a');
    const currentRuntimeId = runtimeId('1b');
    const warnings: string[] = [];
    const output = {
      runtimeId: staleRuntimeId,
      entityId: entityId('1c'),
      signerId: runtimeId('1d'),
      entityTxs: [],
    } satisfies RoutedEntityInput;
    const env = {
      runtimeId: runtimeId('1e'),
      warn: (_scope: string, code: string) => warnings.push(code),
    } as unknown as RuntimeReplica;

    const planned = planEntityOutputs(env, [output], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure ??= {},
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => deliveryAccepted('TEST_DELIVERED'),
        getVerifiedRuntimeRoute: () => ({ runtimeId: currentRuntimeId, lastUpdated: 2 }),
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => staleRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => staleRuntimeId,
    });

    expect(planned.remoteOutputs[0]?.targetRuntimeId).toBe(currentRuntimeId);
    expect(planned.remoteOutputs[0]?.output.runtimeId).toBe(currentRuntimeId);
    expect(warnings).toEqual(['ROUTE_TARGET_RUNTIME_REBOUND']);
  });

  test('does not rebind a durable output from an unverified runtime hint', () => {
    const persistedRuntimeId = runtimeId('1a');
    const hintedRuntimeId = runtimeId('1b');
    const warnings: string[] = [];
    const output = {
      runtimeId: persistedRuntimeId,
      entityId: entityId('1c'),
      signerId: runtimeId('1d'),
      entityTxs: [],
    } satisfies RoutedEntityInput;
    const env = {
      runtimeId: runtimeId('1e'),
      warn: (_scope: string, code: string) => warnings.push(code),
    } as unknown as RuntimeReplica;

    const planned = planEntityOutputs(env, [output], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure ??= {},
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => hintedRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => hintedRuntimeId,
    });

    expect(planned.remoteOutputs[0]?.targetRuntimeId).toBe(persistedRuntimeId);
    expect(warnings).toEqual(['ROUTE_TARGET_RUNTIME_CHANGE_UNVERIFIED']);
  });

  test('never falls through to P2P after the authoritative direct server misses', () => {
    const targetRuntimeId = runtimeId('22');
    const warnings: string[] = [];
    const p2pCalls: Array<{ targetRuntimeId: string; envelope: RuntimeEntityInputsEnvelope; ingressTimestamp?: number }> = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 1234,
      },
      infrastructure: {
        directEntityInputsDispatch: () => deliveryDeferred({ outcome: 'deferred', code: 'ROUTE_DIRECT_MISS_FAILOVER' }),
      },
      warn: (_scope: string, code: string) => {
        warnings.push(code);
      },
    } as unknown as RuntimeReplica;
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('33'),
      signerId: runtimeId('34'),
      sourceRuntimeFrame: { height: 9, timestamp: 1234 },
      entityTxs: [{
        type: 'registerCrossJurisdictionSwap',
        data: { route: { orderId: 'route-1' } },
      } as any],
    };

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: (runtimeId, envelope, ingressTimestamp) => {
          p2pCalls.push({ targetRuntimeId: runtimeId, envelope, ingressTimestamp });
          return deliveryAccepted('P2P_ENTITY_INPUT_DELIVERED');
        },
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).not.toThrow();

    // A direct miss retains the committed output for this target; it never
    // falls through to P2P and never halts the Hub.
    expect(env.pendingNetworkOutputs).toHaveLength(1);
    expect(p2pCalls).toHaveLength(0);
    expect(warnings).not.toContain('ROUTE_DIRECT_SOCKET_REQUIRED');
  });

  test('uses typed P2P delivery dispatch', () => {
    const targetRuntimeId = runtimeId('21');
    const p2pCalls: Array<{ targetRuntimeId: string; envelope: RuntimeEntityInputsEnvelope; ingressTimestamp?: number }> = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 4321,
      },
      infrastructure: {},
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('31'),
      signerId: runtimeId('32'),
      sourceRuntimeFrame: { height: 10, timestamp: 4321 },
      entityTxs: [],
    };

    dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: (runtimeId, envelope, ingressTimestamp) => {
          p2pCalls.push({ targetRuntimeId: runtimeId, envelope, ingressTimestamp });
          return {
            outcome: 'delivered',
            code: 'P2P_ENTITY_INPUT_DELIVERED',
            retryable: false,
            fatal: false,
            terminal: true,
          };
        },
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(p2pCalls).toHaveLength(1);
    expect(p2pCalls[0]?.targetRuntimeId).toBe(targetRuntimeId);
    expect(p2pCalls[0]?.ingressTimestamp).toBe(4321);
  });

  test('rejects malformed typed P2P delivery results', () => {
    const targetRuntimeId = runtimeId('2b');
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 4331,
      },
      infrastructure: {},
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('41'),
      signerId: runtimeId('42'),
      sourceRuntimeFrame: { height: 11, timestamp: 4331 },
      entityTxs: [],
    };

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: (() => true) as any,
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).toThrow(/ROUTE_P2P_INVALID_DELIVERY_RESULT/);
  });

  test('accepts typed direct dispatch delivery without touching P2P', () => {
    const targetRuntimeId = runtimeId('24');
    const p2pCalls: unknown[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 2468,
      },
      infrastructure: {
        directEntityInputsDispatch: () => ({
          outcome: 'delivered',
          code: 'ROUTE_DIRECT_DELIVERED',
          retryable: false,
          fatal: false,
          terminal: true,
        }),
      },
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('3a'),
      signerId: runtimeId('3b'),
      sourceRuntimeFrame: { height: 12, timestamp: 2468 },
      entityTxs: [],
    };

    dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => {
          p2pCalls.push(true);
          return deliveryAccepted('P2P_ENTITY_INPUT_DELIVERED');
        },
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(p2pCalls).toHaveLength(0);
  });

  test('a same-frame commit certificate supersedes its still-pending proposal', () => {
    const targetRuntimeId = runtimeId('2c');
    const targetEntityId = entityId('2d');
    const targetSignerId = runtimeId('2e');
    const proposal = proposalOutput(
      targetRuntimeId,
      targetEntityId,
      targetSignerId,
      4,
      '0xframe04',
      `0x${'a1'.repeat(65)}`,
    );
    const certificate = committedOutput(
      targetRuntimeId,
      targetEntityId,
      targetSignerId,
      4,
      '0xframe04',
      `0x${'b2'.repeat(65)}`,
    );

    expect(carriesEntityCommitNotification(proposal)).toBe(false);
    expect(carriesEntityCommitNotification(certificate)).toBe(true);

    for (const outputs of [[proposal, certificate], [certificate, proposal]]) {
      const pending = buildPendingNetworkOutputs(outputs);
      expect(pending).toHaveLength(1);
      expect(carriesEntityCommitNotification(pending[0]!)).toBe(true);

      const delivered = dispatchFrameOutputs(pending as DeliverableEntityInput[]);
      expect(delivered).toHaveLength(1);
      expect(carriesEntityCommitNotification(delivered[0]!)).toBe(true);
    }
  });

  test('rejects untyped boolean direct dispatch results', () => {
    const targetRuntimeId = runtimeId('2a');
    const p2pCalls: unknown[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 2469,
      },
      infrastructure: {
        directEntityInputsDispatch: (() => true) as any,
      },
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('3e'),
      signerId: runtimeId('3f'),
      sourceRuntimeFrame: { height: 13, timestamp: 2469 },
      entityTxs: [],
    };

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => {
          p2pCalls.push(true);
          return deliveryAccepted('P2P_ENTITY_INPUT_DELIVERED');
        },
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).toThrow(/ROUTE_DIRECT_INVALID_DELIVERY_RESULT/);
    expect(p2pCalls).toHaveLength(0);
  });

  test('retains a not-ready recipient in the existing outbox and never touches P2P', () => {
    const targetRuntimeId = runtimeId('25');
    const p2pCalls: Array<{ targetRuntimeId: string; envelope: RuntimeEntityInputsEnvelope; ingressTimestamp?: number }> = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 1357,
      },
      infrastructure: {
        directEntityInputsDispatch: () => ({
          outcome: 'deferred',
          code: 'ROUTE_DIRECT_RECIPIENT_NOT_READY',
          retryable: true,
          fatal: false,
          terminal: false,
        }),
      },
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('3c'),
      signerId: runtimeId('3d'),
      sourceRuntimeFrame: { height: 14, timestamp: 1357 },
      entityTxs: [],
    };

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: (runtimeId, envelope, ingressTimestamp) => {
          p2pCalls.push({ targetRuntimeId: runtimeId, envelope, ingressTimestamp });
          return deliveryAccepted('P2P_ENTITY_INPUT_DELIVERED');
        },
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).not.toThrow();
    expect(env.pendingNetworkOutputs).toEqual([output]);

    expect(p2pCalls).toHaveLength(0);
  });

  // The direct socket is authenticated and the peer is ready, but this
  // Runtime's own signed return route is not published on it yet. The
  // transport announced the profile and handed off no bytes, so the committed
  // output must be retained for the next frame. Escalating this deferral to
  // ROUTE_SEND_NOT_DELIVERED fails the committed frame and leaves the outbox
  // undrainable behind a halted loop (MARKET_MAKER_BOOTSTRAP_STALLED).
  test('retains an unpublished source profile in the outbox instead of failing the send', () => {
    const targetRuntimeId = runtimeId('26');
    const env = {
      runtimeId: runtimeId('11'),
      state: { timestamp: 1357 },
      infrastructure: {},
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('3e'),
      signerId: runtimeId('3f'),
      sourceRuntimeFrame: { height: 15, timestamp: 1357 },
      entityTxs: [],
    };

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => ({
          outcome: 'deferred',
          code: 'P2P_DIRECT_SOURCE_PROFILE_NOT_READY',
          retryable: true,
          fatal: false,
          terminal: false,
        }),
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).not.toThrow();
    expect(env.pendingNetworkOutputs).toEqual([output]);
  });

  test('sendEntityInputWithRouting exposes typed remote delivery result', () => {
    const targetRuntimeId = runtimeId('23');
    const p2pCalls: Array<{ targetRuntimeId: string; envelope: RuntimeEntityInputsEnvelope; ingressTimestamp?: number }> = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  height: 15,
  timestamp: 2345,
      },
      infrastructure: {},
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const input: RoutedEntityInput = {
      entityId: entityId('35'),
      signerId: runtimeId('36'),
      entityTxs: [{
        type: 'openAccount',
        data: { targetEntityId: entityId('37') },
      } as any],
    };

    const result = sendEntityInputWithRouting(env, input, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: (runtimeId, envelope, ingressTimestamp) => {
          p2pCalls.push({ targetRuntimeId: runtimeId, envelope, ingressTimestamp });
          return deliveryAccepted('P2P_ENTITY_INPUT_DELIVERED');
        },
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(result).toMatchObject({
      delivery: {
        outcome: 'delivered',
        code: 'ROUTE_REMOTE_DELIVERED',
        retryable: false,
        fatal: false,
        terminal: true,
      },
    });
    expect(p2pCalls).toHaveLength(1);
    expect(p2pCalls[0]?.envelope).toMatchObject({
      sourceRuntimeHeight: 15,
      sourceRuntimeTimestamp: 2345,
      entityInputs: [expect.objectContaining({ runtimeId: targetRuntimeId })],
    });
  });

  test('sendEntityInputWithRouting exposes typed local queue result', () => {
    const queued: RoutedEntityInput[] = [];
    const localEntityId = entityId('38');
    const localSignerId = runtimeId('39');
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 3456,
      },
      infrastructure: {},
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const input: RoutedEntityInput = {
      entityId: localEntityId,
      signerId: localSignerId,
      entityTxs: [],
    };

    const result = sendEntityInputWithRouting(env, input, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: (_env, entityInputs) => {
        queued.push(...entityInputs);
      },
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: (_env, entity, signer) => entity === localEntityId && signer === localSignerId,
      resolveSoleLocalSignerForEntity: () => localSignerId,
      resolveRuntimeIdForEntity: () => null,
      resolveRuntimeIdForCrossJurisdictionEntity: () => null,
    });

    expect(result).toMatchObject({
      delivery: {
        outcome: 'queued',
        code: 'ROUTE_LOCAL_QUEUED',
        retryable: false,
        fatal: false,
        terminal: true,
      },
    });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.entityId).toBe(localEntityId);
  });

  test('sendEntityInputWithRouting queues local tx-bearing input once without retaining it in pendingNetworkOutputs', () => {
    const queued: RoutedEntityInput[] = [];
    const localEntityId = entityId('38');
    const localSignerId = runtimeId('39');
    const env = {
      runtimeId: runtimeId('11'),
      state: { height: 5, timestamp: 3456, eReplicas: new Map() },
      infrastructure: {},
      pendingNetworkOutputs: [],
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const input: RoutedEntityInput = {
      entityId: localEntityId,
      signerId: localSignerId,
      entityTxs: [{ type: 'openAccount', data: { targetEntityId: entityId('40') } } as any],
    };
    const deps = {
      ensureRuntimeInfrastructure: (targetEnv: RuntimeReplica) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: (_env: RuntimeReplica, entityInputs: RoutedEntityInput[]) => {
        queued.push(...entityInputs);
      },
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: (_env: RuntimeReplica, entity: string, signer: string) =>
        entity === localEntityId && signer === localSignerId,
      resolveSoleLocalSignerForEntity: () => localSignerId,
      resolveRuntimeIdForEntity: () => null,
      resolveRuntimeIdForCrossJurisdictionEntity: () => null,
    };

    const result = sendEntityInputWithRouting(env, input, deps);
    expect(result).toMatchObject({
      delivery: { outcome: 'queued', code: 'ROUTE_LOCAL_QUEUED', retryable: false, terminal: true },
    });
    expect(env.pendingNetworkOutputs).toEqual([]);
    expect(queued).toHaveLength(1);
    sendEntityInputWithRouting(env, { entityId: localEntityId, signerId: localSignerId, entityTxs: [] }, deps);
    expect(queued.filter(row => (row.entityTxs?.length ?? 0) > 0)).toHaveLength(1);
  });

  test('mergeRoutedEntityOutput is idempotent when merging identical ordinary runtimeOutput envelopes', () => {
    const sourceEntityId = entityId('a1');
    const targetEntityId = entityId('a2');
    const output: RoutedEntityInput = {
      entityId: targetEntityId,
      signerId: runtimeId('a3'),
      entityTxs: [{
        type: 'runtimeOutput',
        data: {
          protocol: 'cross-j',
          sourceEntityId,
          sourceSignerId: runtimeId('a4'),
          targetEntityId,
          entityTxs: [{ type: 'crossJurisdictionFillNotice', data: { orderId: 'dup-ord', fillSeq: 1 } }],
        },
      } as any],
    };
    const merged = mergeRoutedEntityOutput(structuredClone(output), structuredClone(output));
    expect(merged.entityTxs).toHaveLength(1);
  });

  test('mergeRoutedEntityOutput unions ordinary tx multisets idempotently while preserving multiplicity', () => {
    const sourceEntityId = entityId('a1');
    const targetEntityId = entityId('a2');
    const wrap = (orderIds: string[]): RoutedEntityInput => ({
      entityId: targetEntityId,
      signerId: runtimeId('a3'),
      entityTxs: orderIds.map(orderId => ({
        type: 'runtimeOutput',
        data: {
          protocol: 'cross-j',
          sourceEntityId,
          sourceSignerId: runtimeId('a4'),
          targetEntityId,
          entityTxs: [{ type: 'crossJurisdictionFillNotice', data: { orderId, fillSeq: 1 } }],
        },
      } as any)),
    });
    const ab = mergeRoutedEntityOutput(wrap(['A']), wrap(['B']));
    expect(ab.entityTxs).toHaveLength(2);
    const abb = mergeRoutedEntityOutput(ab, wrap(['B']));
    expect(abb.entityTxs).toHaveLength(2);

    const aa = mergeRoutedEntityOutput(wrap(['A']), wrap(['A', 'A']));
    expect(aa.entityTxs).toHaveLength(2);
    const aaaa = mergeRoutedEntityOutput(aa, wrap(['A', 'A']));
    expect(aaaa.entityTxs).toHaveLength(2);
  });

  test('more retained outputs than the outbox cap are kept, never a Hub halt', () => {
    // Slots are per target, so the cap counts distinct offline counterparties:
    // a Hub reaches it organically, and the throw halted it on every restart.
    const outputs: RoutedEntityInput[] = Array.from({ length: LIMITS.MAX_PENDING_NETWORK_OUTPUTS + 1 }, (_, index) => ({
      runtimeId: runtimeId('a1'),
      entityId: `0x${index.toString(16).padStart(64, '0')}`,
      signerId: runtimeId('a2'),
      sourceRuntimeFrame: { height: 1, timestamp: 1 },
      entityTxs: [{ type: 'openAccount', data: { targetEntityId: entityId('a3') } } as any],
    }));
    expect(buildPendingNetworkOutputs(outputs)).toHaveLength(LIMITS.MAX_PENDING_NETWORK_OUTPUTS + 1);
  });

  test('a dropped direct send retains that target in committed order, never a Hub halt', () => {
    // A peer that stops reading its socket makes Bun drop the send. That was a
    // post-commit ROUTE_DIRECT_NOT_DELIVERED throw, again after every restart.
    const slow = runtimeId('91');
    const live = runtimeId('92');
    const sent: Array<{ target: string; height: number }> = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: { timestamp: 4_000 },
      infrastructure: {
        directEntityInputsDispatch: (target: string, envelope: RuntimeEntityInputsEnvelope) => {
          sent.push({ target, height: envelope.sourceRuntimeHeight });
          return target === slow
            ? deliveryFailure({ category: 'TransientRace', code: 'ROUTE_DIRECT_SEND_FAILED', terminal: true })
            : deliveryAccepted('ROUTE_DIRECT_DELIVERED');
        },
      },
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;
    const output = (target: string, signer: string, height: number): DeliverableEntityInput => ({
      runtimeId: target,
      entityId: entityId(signer),
      signerId: runtimeId(signer),
      sourceRuntimeFrame: { height, timestamp: 4_000 + height },
      entityTxs: [{ type: 'openAccount', data: { targetEntityId: entityId('99') } } as any],
    });
    const outputs = [output(slow, '93', 1), output(live, '94', 1), output(slow, '95', 2)];

    expect(() => dispatchEntityOutputs(env, outputs.map(item => ({ output: item, targetRuntimeId: item.runtimeId! })), {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => slow,
      resolveRuntimeIdForCrossJurisdictionEntity: () => slow,
    })).not.toThrow();

    expect(sent.filter(item => item.target === slow)).toHaveLength(1);
    expect(sent.some(item => item.target === live)).toBe(true);
    expect(env.pendingNetworkOutputs?.map(item => item.runtimeId)).toEqual([slow, slow]);
  });

  test('retains the output when P2P reports a transient transport failure', () => {
    const targetRuntimeId = runtimeId('77');
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('78'),
      signerId: runtimeId('79'),
      sourceRuntimeFrame: { height: 16, timestamp: 9012 },
      entityTxs: [{
        type: 'openAccount',
        data: { targetEntityId: entityId('80') },
      } as any],
    };
    const errors: Array<{ code: string; entityId?: string; runtimeId?: string; error?: string; delivery?: unknown }> = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 9012,
      },
      infrastructure: {},
      error: (_scope: string, code: string, payload: any) => {
        errors.push({ code, ...payload });
      },
    } as unknown as RuntimeReplica;

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => deliveryFailure({
          category: 'TransientRace',
          code: 'P2P_SEND_RETURNED_FALSE',
          message: 'P2P enqueue returned false',
          terminal: false,
        }),
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).not.toThrow();
    expect(env.pendingNetworkOutputs).toHaveLength(1);
    expect(errors).toEqual([expect.objectContaining({
      code: 'ROUTE_SEND_FAILED',
      runtimeId: targetRuntimeId,
      delivery: expect.objectContaining({ code: 'P2P_SEND_RETURNED_FALSE' }),
    })]);
  });

  test('fails loud when neither direct dispatch nor P2P is available', () => {
    const targetRuntimeId = runtimeId('44');
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('55'),
      signerId: runtimeId('56'),
      sourceRuntimeFrame: { height: 17, timestamp: 5678 },
      entityTxs: [],
    };
    const errors: string[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 5678,
      },
      infrastructure: {},
      error: (_scope: string, code: string) => errors.push(code),
    } as unknown as RuntimeReplica;

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).toThrow(`ROUTE_P2P_UNAVAILABLE:${targetRuntimeId}`);
    expect(errors).toEqual(['ROUTE_P2P_UNAVAILABLE']);
  });

  test('fails fast when P2P reports a routing contradiction', () => {
    const targetRuntimeId = runtimeId('81');
    const output: DeliverableEntityInput = {
      runtimeId: targetRuntimeId,
      entityId: entityId('82'),
      signerId: runtimeId('83'),
      sourceRuntimeFrame: { height: 19, timestamp: 5678 },
      entityTxs: [],
    };
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  timestamp: 5678,
      },
      infrastructure: {},
      warn: () => {},
      error: () => {},
    } as unknown as RuntimeReplica;

    expect(() => dispatchEntityOutputs(env, [{ output, targetRuntimeId }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => ({
        enqueueEntityInputsDelivery: () => deliveryFailure({
          category: 'Contradiction',
          code: 'P2P_ROUTE_CORRUPT',
          terminal: true,
        }),
      }),
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    })).toThrow(/ROUTE_SEND_NOT_DELIVERED/);
  });

  test('retargets trigger-only local outputs to the exact sole local signer before enqueue', () => {
    const localEntityId = entityId('66');
    const staleSignerId = runtimeId('67');
    const actualSignerId = runtimeId('68');
    const warnings: string[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      warn: (_scope: string, code: string) => warnings.push(code),
      error: () => {},
      infrastructure: { entityRuntimeHints: new Map() },
    } as unknown as RuntimeReplica;

    const result = planEntityOutputs(env, [{
      entityId: localEntityId,
      signerId: staleSignerId,
      entityTxs: [],
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: (_env, _entity, signerId) => signerId === actualSignerId,
      resolveSoleLocalSignerForEntity: () => actualSignerId,
      resolveRuntimeIdForEntity: () => null,
      resolveRuntimeIdForCrossJurisdictionEntity: () => null,
    });

    expect(result.localOutputs).toHaveLength(1);
    expect(result.localOutputs[0]?.signerId).toBe(actualSignerId);
    expect(warnings).toContain('ROUTE_RETARGET_LOCAL_TRIGGER_SIGNER');
  });

  test('retargets trigger-only remote outputs to the signed Profile authority before delivery', () => {
    const targetRuntimeId = runtimeId('69');
    const targetEntityId = entityId('6a');
    const staleSenderSignerId = runtimeId('6b');
    const profileSeed = 'runtime-routing-trigger-profile';
    const targetSignerId = deriveSignerAddressSync(profileSeed, '1').toLowerCase();
    const warnings: string[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      warn: (_scope: string, code: string) => warnings.push(code),
      error: () => {},
      infrastructure: {},
      gossip: gossipProfiles([signedRouteProfile(targetEntityId, targetRuntimeId, profileSeed)]),
    } as unknown as RuntimeReplica;

    const result = planEntityOutputs(env, [{
      entityId: targetEntityId,
      signerId: staleSenderSignerId,
      entityTxs: [],
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(result.remoteOutputs).toHaveLength(1);
    expect(result.remoteOutputs[0]?.output.signerId).toBe(targetSignerId);
    expect(warnings).toContain('ROUTE_RETARGET_REMOTE_PROFILE_SIGNER');
  });

  test('a tx-bearing output keeps its certified signer when the gossip profile lags, never a halt', () => {
    // The signer comes from the counterparty's certified Account Hanko. After
    // a board rotation the Profile can lag; the throw halted the sender on
    // every re-plan of the retained output. Never retargeted to gossip either.
    const targetRuntimeId = runtimeId('69');
    const targetEntityId = entityId('6a');
    const staleSenderSignerId = runtimeId('6b');
    const profileSeed = 'runtime-routing-stale-profile';
    const targetSignerId = deriveSignerAddressSync(profileSeed, '1').toLowerCase();
    const errors: string[] = [];
    const warnings: string[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      warn: (_scope: string, code: string) => warnings.push(code),
      error: (_scope: string, code: string) => errors.push(code),
      infrastructure: {},
      gossip: gossipProfiles([signedRouteProfile(targetEntityId, targetRuntimeId, profileSeed)]),
    } as unknown as RuntimeReplica;

    const result = planEntityOutputs(env, [{
      entityId: targetEntityId,
      signerId: staleSenderSignerId,
      entityTxs: [{ type: 'accountInput', data: { fromEntityId: entityId('6d'), toEntityId: targetEntityId } } as any],
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(result.remoteOutputs[0]?.output.signerId).toBe(staleSenderSignerId);
    expect(result.remoteOutputs[0]?.output.signerId).not.toBe(targetSignerId);
    expect(warnings).toContain('ROUTE_REMOTE_SIGNER_PROFILE_STALE');
    expect(errors).toEqual([]);
  });

  test('routes tx-bearing remote outputs when signer matches signed Profile authority', () => {
    const targetRuntimeId = runtimeId('69');
    const targetEntityId = entityId('6a');
    const profileSeed = 'runtime-routing-tx-profile';
    const profileSignerId = deriveSignerAddressSync(profileSeed, '1').toLowerCase();
    const errors: string[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      warn: () => {},
      error: (_scope: string, code: string) => errors.push(code),
      infrastructure: {},
      gossip: {
        getProfiles: () => [signedRouteProfile(targetEntityId, targetRuntimeId, profileSeed)],
      },
    } as unknown as RuntimeReplica;

    const result = planEntityOutputs(env, [{
      entityId: targetEntityId,
      signerId: profileSignerId,
      entityTxs: [{ type: 'accountInput', data: { fromEntityId: entityId('6d'), toEntityId: targetEntityId } } as any],
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(result.remoteOutputs).toHaveLength(1);
    expect(result.remoteOutputs[0]?.output.signerId).toBe(profileSignerId);
    expect(errors).not.toContain('ROUTE_REMOTE_SIGNER_MISMATCH');
  });

  test('routes consensus-only remote outputs without retargeting to primary gossip validator', () => {
    const targetRuntimeId = runtimeId('69');
    const targetEntityId = entityId('6a');
    const profileSeed = 'runtime-routing-consensus-profile';
    const primarySignerId = deriveSignerAddressSync(profileSeed, '1').toLowerCase();
    const secondarySignerId = runtimeId('6c');
    const warnings: string[] = [];
    const errors: string[] = [];
    const proposalHash = testFrameHash('0xproposal');
    const env = {
      runtimeId: runtimeId('11'),
      warn: (_scope: string, code: string) => warnings.push(code),
      error: (_scope: string, code: string) => errors.push(code),
      infrastructure: {},
      gossip: {
        getProfiles: () => [signedRouteProfile(targetEntityId, targetRuntimeId, profileSeed)],
      },
    } as unknown as RuntimeReplica;

    const proposedFrameResult = planEntityOutputs(env, [{
      entityId: targetEntityId,
      signerId: secondarySignerId,
      proposedFrame: {
        height: 7,
        timestamp: 7,
        hash: proposalHash,
        parentFrameHash: frameParentHash(6),
        stateRoot: `0x${'11'.repeat(32)}`,
        authorityRoot: `0x${'22'.repeat(32)}`,
        txs: [],
        events: [],
        entityContext: emptyEntityContext(
          targetEntityId,
          primarySignerId,
          7,
          frameParentHash(6),
        ),
        leader: { proposerSignerId: primarySignerId, view: 0 },
        hashesToSign: [{ hash: proposalHash, type: 'entityFrame', context: 'entity-frame:7' }],
        collectedSigs: new Map(),
      } as never,
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });
    const precommitResult = planEntityOutputs(env, [{
      entityId: targetEntityId,
      signerId: secondarySignerId,
      hashPrecommitFrame: { height: 7, frameHash: proposalHash },
      hashPrecommits: new Map([[primarySignerId, [`0x${'11'.repeat(65)}`]]]),
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(proposedFrameResult.remoteOutputs[0]?.output.signerId).toBe(secondarySignerId);
    expect(precommitResult.remoteOutputs[0]?.output.signerId).toBe(secondarySignerId);
    expect(warnings).not.toContain('ROUTE_RETARGET_REMOTE_PROFILE_SIGNER');
    expect(errors).not.toContain('ROUTE_REMOTE_SIGNER_MISMATCH');
  });

  test('resolves remote runtime directly from gossip profile when hint cache is empty', () => {
    const targetRuntimeId = runtimeId('6e');
    const targetEntityId = entityId('6f');
    const env = {
      state: {
  timestamp: 1234,
      },
      infrastructure: {},
      gossip: gossipProfiles([{
          entityId: targetEntityId,
          runtimeId: targetRuntimeId,
          metadata: { board: { validators: [{ signerId: runtimeId('70') }] } },
        } as Profile]),
    } as unknown as RuntimeReplica;

    const resolved = resolveRuntimeIdForEntity(env, targetEntityId, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
    });

    expect(resolved).toBe(targetRuntimeId);
    expect(env.infrastructure.entityRuntimeHints?.get(targetEntityId)?.seenAt).toBe(1234);
  });

  test('entity runtime hint ttl uses deterministic env timestamp', () => {
    const targetRuntimeId = runtimeId('71');
    const targetEntityId = entityId('72');
    const env = {
      state: {
  timestamp: 10_000,
      },
      infrastructure: { entityRuntimeHints: new Map() },
      gossip: gossipProfiles([{
          entityId: targetEntityId,
          runtimeId: targetRuntimeId,
          metadata: { board: { validators: [{ signerId: runtimeId('73') }] } },
        } as Profile]),
    } as unknown as RuntimeReplica;
    const deps = {
      ensureRuntimeInfrastructure: (targetEnv: RuntimeReplica) => targetEnv.infrastructure!,
    };

    expect(resolveRuntimeIdForEntity(env, targetEntityId, deps)).toBe(targetRuntimeId);
    expect(env.infrastructure!.entityRuntimeHints!.get(targetEntityId)?.seenAt).toBe(10_000);

    env.state.timestamp = 70_001;
    env.gossip = gossipProfiles([]) as never;
    expect(resolveRuntimeIdForEntity(env, targetEntityId, deps)).toBeNull();
  });

  test('fails fast on tx-bearing local outputs with stale signer instead of enqueueing a retry loop', () => {
    const localEntityId = entityId('69');
    const staleSignerId = runtimeId('6a');
    const actualSignerId = runtimeId('6b');
    const errors: string[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      warn: () => {},
      error: (_scope: string, code: string) => errors.push(code),
      state: { eReplicas: new Map() },
      infrastructure: {},
    } as unknown as RuntimeReplica;

    expect(() => planEntityOutputs(env, [{
      entityId: localEntityId,
      signerId: staleSignerId,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: entityId('6c'),
          tokenId: 1,
          amount: 1n,
          route: [localEntityId, entityId('6c')],
        },
      } as any],
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: (_env, _entity, signerId) => signerId === actualSignerId,
      resolveSoleLocalSignerForEntity: () => actualSignerId,
      resolveRuntimeIdForEntity: () => null,
      resolveRuntimeIdForCrossJurisdictionEntity: () => null,
    })).toThrow(/ROUTE_LOCAL_SIGNER_MISMATCH/);
    expect(errors).toContain('ROUTE_LOCAL_SIGNER_MISMATCH');
  });

  test('routes multi-signer outputs remotely when this runtime lacks the target signer', () => {
    const multiEntityId = entityId('74');
    const remoteSignerId = runtimeId('75');
    const targetRuntimeId = runtimeId('76');
    const errors: string[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      warn: () => {},
      error: (_scope: string, code: string) => errors.push(code),
      state: { eReplicas: new Map() },
      infrastructure: {},
    } as unknown as RuntimeReplica;

    const result = planEntityOutputs(env, [{
      entityId: multiEntityId,
      signerId: remoteSignerId,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: entityId('77'),
          tokenId: 1,
          amount: 1n,
          route: [multiEntityId, entityId('77')],
        },
      } as any],
    }], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      resolveRuntimeIdForEntity: () => targetRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => targetRuntimeId,
    });

    expect(result.localOutputs).toEqual([]);
    expect(result.remoteOutputs).toHaveLength(1);
    expect(result.remoteOutputs[0]?.targetRuntimeId).toBe(targetRuntimeId);
    expect(result.remoteOutputs[0]?.output.signerId).toBe(remoteSignerId);
    expect(errors).not.toContain('ROUTE_LOCAL_SIGNER_MISMATCH');
  });

  test('board consensus goes to the runtime of that exact co-signer, or nowhere', () => {
    const boardEntityId = entityId('78');
    const coSignerId = runtimeId('79');
    const localSignerId = runtimeId('7a');
    const coSignerRuntimeId = runtimeId('7b');
    const localRuntimeId = runtimeId('11');
    const plan = (coSignerRoute: string | null, extra: Partial<RoutedEntityInput> = {}) => planEntityOutputs({
      runtimeId: localRuntimeId,
      warn: () => {},
      state: { eReplicas: new Map() },
      infrastructure: { verifiedProfileRoutes: new Map(coSignerRoute ? [[generateLazyEntityId([coSignerId], 1n).toLowerCase(), {
        runtimeId: coSignerRoute, runtimeSignerId: coSignerId, runtimeEncPubKey: '', lastUpdated: 1,
      }]] : []) },
    } as unknown as RuntimeReplica, [{
      entityId: boardEntityId,
      signerId: coSignerId,
      hashPrecommitFrame: { height: 7, frameHash: `0x${'77'.repeat(32)}` },
      hashPrecommits: new Map([[localSignerId, [`0x${'66'.repeat(65)}`]]]),
      ...extra,
    } as unknown as RoutedEntityInput], {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      getP2P: () => null,
      enqueueRuntimeInputs: () => {},
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: (_env, _entity, signerId) => signerId === localSignerId,
      resolveSoleLocalSignerForEntity: () => localSignerId,
      // The Entity-level route of a board hosted here is this runtime itself.
      resolveRuntimeIdForEntity: () => localRuntimeId,
      resolveRuntimeIdForCrossJurisdictionEntity: () => null,
    });
    const targets = (result: ReturnType<typeof plan>) => result.remoteOutputs.map(output => output.targetRuntimeId);

    expect(targets(plan(coSignerRuntimeId))).toEqual([coSignerRuntimeId]);
    // A retained output stays bound to the runtime that the WAL recorded for it.
    expect(targets(plan(null, { runtimeId: coSignerRuntimeId }))).toEqual([coSignerRuntimeId]);
    const dropped = plan(null);
    expect([dropped.localOutputs, dropped.remoteOutputs, dropped.orderedOutputs]).toEqual([[], [], []]);
  });

  test('fails fast on inbound tx-bearing P2P input with stale signer', () => {
    const localEntityId = entityId('70');
    const actualSignerId = runtimeId('71');
    const staleSignerId = runtimeId('72');
    const errors: string[] = [];
    const enqueued: RoutedEntityInput[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  eReplicas: new Map([[`${localEntityId}:${actualSignerId}`, { entityId: localEntityId, signerId: actualSignerId }]]),
      },
      infrastructure: { entityRuntimeHints: new Map() },
      warn: () => {},
      info: () => {},
      error: (_scope: string, code: string) => errors.push(code),
    } as unknown as RuntimeReplica;

    expect(() => routeInboundP2PEntityInput(env, runtimeId('12'), {
      runtimeId: runtimeId('11'),
      entityId: localEntityId,
      signerId: staleSignerId,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: entityId('73'),
          tokenId: 1,
          amount: 1n,
          route: [localEntityId, entityId('73')],
        },
      } as any],
    }, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      enqueueRuntimeInputs: (_targetEnv, inputs) => {
        enqueued.push(...(inputs ?? []));
      },
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: (_targetEnv, _entity, signerId) => signerId === actualSignerId,
      resolveSoleLocalSignerForEntity: () => actualSignerId,
      getP2P: () => null,
      startRuntimeLoop: () => {},
      processRuntime: async () => undefined,
    })).toThrow(/INBOUND_ENTITY_SIGNER_MISMATCH/);
    expect(errors).toContain('INBOUND_ENTITY_SIGNER_MISMATCH');
    expect(enqueued).toHaveLength(0);
  });

  test('admits a batched raw AccountInput lane for one target Entity', () => {
    const localEntityId = entityId('74');
    const signerId = runtimeId('75');
    const sourceRuntimeId = runtimeId('76');
    const enqueued: RoutedEntityInput[] = [];
    const entityTxs = [entityId('77'), entityId('78')].map(fromEntityId => ({
      type: 'accountInput' as const,
      data: {
        kind: 'ack' as const,
        fromEntityId,
        toEntityId: localEntityId,
        ack: { height: 1, frameHash: `0x${'79'.repeat(32)}`, frameHanko: '0x01' },
      },
    }));
    const env = {
      runtimeId: runtimeId('11'),
      state: {
        eReplicas: new Map([[`${localEntityId}:${signerId}`, { entityId: localEntityId, signerId }]]),
      },
      infrastructure: { entityRuntimeHints: new Map() },
      warn: () => {}, info: () => {}, error: () => {},
    } as unknown as RuntimeReplica;
    const input = { entityId: localEntityId, signerId, entityTxs };

    expect(routeInboundP2PEntityInput(env, sourceRuntimeId, input, {
      ensureRuntimeInfrastructure: target => target.infrastructure!,
      enqueueRuntimeInputs: (_target, inputs) => enqueued.push(...(inputs ?? [])),
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: () => true,
      resolveSoleLocalSignerForEntity: () => signerId,
      getP2P: () => null,
    })).toEqual({ kind: 'queued' });
    expect(enqueued).toEqual([{ ...input, from: sourceRuntimeId }]);
  });

  test('fails fast on inbound tx-bearing P2P input for an unknown local entity', () => {
    const targetEntityId = entityId('7b');
    const signerId = runtimeId('7c');
    const errors: string[] = [];
    const enqueued: RoutedEntityInput[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  eReplicas: new Map(),
      },
      infrastructure: { entityRuntimeHints: new Map() },
      warn: () => {},
      info: () => {},
      error: (_scope: string, code: string) => errors.push(code),
    } as unknown as RuntimeReplica;

    expect(() => routeInboundP2PEntityInput(env, runtimeId('12'), {
      runtimeId: runtimeId('11'),
      entityId: targetEntityId,
      signerId,
      entityTxs: [{
        type: 'openAccount',
        data: {
          targetEntityId: entityId('7d'),
          tokenIds: [1],
        },
      } as any],
    }, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      enqueueRuntimeInputs: (_targetEnv, inputs) => {
        enqueued.push(...(inputs ?? []));
      },
      hasLocalSignerForEntity: () => false,
      hasLocalSignerForEntitySigner: () => false,
      resolveSoleLocalSignerForEntity: () => null,
      getP2P: () => null,
      startRuntimeLoop: () => {},
      processRuntime: async () => undefined,
    })).toThrow(/INBOUND_ENTITY_UNKNOWN_TARGET/);
    expect(errors).toContain('INBOUND_ENTITY_UNKNOWN_TARGET');
    expect(enqueued).toHaveLength(0);
  });

  test('fails fast before enqueueing tx-bearing P2P input into a halted runtime', () => {
    const localEntityId = entityId('7e');
    const signerId = runtimeId('7f');
    const errors: string[] = [];
    const enqueued: RoutedEntityInput[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  eReplicas: new Map([[`${localEntityId}:${signerId}`, { entityId: localEntityId, signerId }]]),
      },
      infrastructure: { entityRuntimeHints: new Map(), halted: true },
      warn: () => {},
      info: () => {},
      error: (_scope: string, code: string) => errors.push(code),
    } as unknown as RuntimeReplica;

    expect(() => routeInboundP2PEntityInput(env, runtimeId('12'), {
      runtimeId: runtimeId('11'),
      entityId: localEntityId,
      signerId,
      entityTxs: [{
        type: 'accountInput',
        data: {
          fromEntityId: entityId('80'),
          toEntityId: localEntityId,
          height: 1,
        },
      } as any],
    }, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      enqueueRuntimeInputs: (_targetEnv, inputs) => {
        enqueued.push(...(inputs ?? []));
      },
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: () => true,
      resolveSoleLocalSignerForEntity: () => signerId,
      getP2P: () => null,
      startRuntimeLoop: () => {},
      processRuntime: async () => undefined,
    })).toThrow(/INBOUND_ENTITY_RUNTIME_HALTED/);
    expect(errors).toContain('INBOUND_ENTITY_RUNTIME_HALTED');
    expect(enqueued).toHaveLength(0);
    expect(env.infrastructure.entityRuntimeHints.size).toBe(0);
  });

  test('fails loud before enqueueing inbound Account input during persistence quiesce', () => {
    const localEntityId = entityId('81');
    const signerId = runtimeId('82');
    const errors: string[] = [];
    const enqueued: RoutedEntityInput[] = [];
    let startCalls = 0;
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  eReplicas: new Map([[`${localEntityId}:${signerId}`, { entityId: localEntityId, signerId }]]),
      },
      infrastructure: { entityRuntimeHints: new Map(), loopActive: false, persistenceQuiescing: true },
      warn: () => {},
      info: () => {},
      error: (_scope: string, code: string) => errors.push(code),
    } as unknown as RuntimeReplica;

    expect(() => routeInboundP2PEntityInput(env, runtimeId('12'), {
      runtimeId: runtimeId('11'),
      entityId: localEntityId,
      signerId,
      entityTxs: [{
        type: 'accountInput',
        data: {
          fromEntityId: entityId('83'),
          toEntityId: localEntityId,
          height: 1,
        },
      } as any],
    }, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      enqueueRuntimeInputs: (_targetEnv, inputs) => {
        enqueued.push(...(inputs ?? []));
      },
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: () => true,
      resolveSoleLocalSignerForEntity: () => signerId,
      getP2P: () => null,
      startRuntimeLoop: () => {
        startCalls += 1;
      },
      processRuntime: async () => undefined,
    })).toThrow(/INBOUND_ENTITY_RUNTIME_QUIESCING/);

    expect(errors).toContain('INBOUND_ENTITY_RUNTIME_QUIESCING');
    expect(enqueued).toHaveLength(0);
    expect(startCalls).toBe(0);
    expect(env.infrastructure.entityRuntimeHints.size).toBe(0);
  });

  test('drains exact ingress accepted before persistence quiesce began', () => {
    const localEntityId = entityId('84');
    const signerId = runtimeId('85');
    const sourceRuntimeId = runtimeId('86');
    const enqueued: RoutedEntityInput[] = [];
    const env = {
      runtimeId: runtimeId('11'),
      state: {
  height: 9,
  eReplicas: new Map([[`${localEntityId}:${signerId}`, { entityId: localEntityId, signerId }]]),
      },
      infrastructure: { entityRuntimeHints: new Map(), persistenceQuiescing: true },
      warn: () => {},
      info: () => {},
    } as unknown as RuntimeReplica;
    const input: RoutedEntityInput = {
      runtimeId: runtimeId('11'),
      entityId: localEntityId,
      signerId,
      hashPrecommitFrame: { height: 3, frameHash: `0x${'87'.repeat(32)}` },
      hashPrecommits: new Map([[runtimeId('88'), [`0x${'89'.repeat(65)}`]]]),
    };

    expect(routeInboundP2PEntityInput(env, sourceRuntimeId, input, {
      ensureRuntimeInfrastructure: (targetEnv) => targetEnv.infrastructure!,
      enqueueRuntimeInputs: (_targetEnv, inputs) => enqueued.push(...(inputs ?? [])),
      hasLocalSignerForEntity: () => true,
      hasLocalSignerForEntitySigner: () => true,
      resolveSoleLocalSignerForEntity: () => signerId,
      getP2P: () => null,
    }, env.state.timestamp, { acceptedBeforeQuiesce: true })).toEqual({ kind: 'queued' });

    expect(enqueued).toEqual([{ ...input, from: sourceRuntimeId }]);
  });

  test('rejects cross-j sibling commands from a remote Runtime before frame admission', () => {
    const localRuntimeId = runtimeId('11');
    const remoteRuntimeId = runtimeId('22');
    const sourceHub = entityId('31');
    const targetHub = entityId('32');
    const sourceHubSigner = runtimeId('41');
    const targetHubSigner = runtimeId('42');
    const env = {
      runtimeId: localRuntimeId,
      state: {
        height: 4,
        eReplicas: new Map([[`${targetHub}:${targetHubSigner}`, { entityId: targetHub, signerId: targetHubSigner }]]),
      },
      infrastructure: {
        entityRuntimeHints: new Map(),
        verifiedProfileRoutes: new Map([[
          sourceHub.toLowerCase(),
          { runtimeId: remoteRuntimeId, runtimeSignerId: sourceHubSigner },
        ]]),
      },
      warn: () => {},
      info: () => {},
    } as unknown as RuntimeReplica;
    const route = {
      orderId: 'remote-hub-sibling-dos',
      source: {
        jurisdiction: 'stack:1:0x1111111111111111111111111111111111111111',
        entityId: entityId('51'),
        counterpartyEntityId: sourceHub,
        tokenId: 1,
        amount: 100n,
      },
      target: {
        jurisdiction: 'stack:2:0x2222222222222222222222222222222222222222',
        entityId: targetHub,
        counterpartyEntityId: entityId('52'),
        tokenId: 1,
        amount: 100n,
      },
      sourceSignerId: runtimeId('53'),
      sourceHubSignerId: sourceHubSigner,
      targetHubSignerId: targetHubSigner,
      targetSignerId: runtimeId('54'),
      status: 'intent',
    };
    const deps = {
      ensureRuntimeInfrastructure: (targetEnv: RuntimeReplica) => targetEnv.infrastructure!,
      enqueueRuntimeInputs: () => {
        throw new Error('must not enqueue remote hub-sibling tx');
      },
      hasLocalSignerForEntity: (_env: RuntimeReplica, id: string) => id.toLowerCase() === targetHub.toLowerCase(),
      hasLocalSignerForEntitySigner: (_env: RuntimeReplica, id: string, signer: string) =>
        id.toLowerCase() === targetHub.toLowerCase() && signer.toLowerCase() === targetHubSigner.toLowerCase(),
      resolveSoleLocalSignerForEntity: () => targetHubSigner,
      getP2P: () => null,
    };

    const reject = (nestedType: string, data: unknown, reason: string) => {
      const input: RoutedEntityInput = {
        runtimeId: localRuntimeId,
        entityId: targetHub,
        signerId: targetHubSigner,
        entityTxs: [{
          type: 'runtimeOutput',
          data: {
            protocol: 'cross-j',
            sourceEntityId: sourceHub,
            sourceSignerId: sourceHubSigner,
            targetEntityId: targetHub,
            entityTxs: [{ type: nestedType, data }],
          },
        } as any],
      };
      expect(() => routeInboundP2PEntityInput(env, remoteRuntimeId, input, deps)).toThrow(`${reason}:${nestedType}`);
    };
    reject('registerCrossJurisdictionSwap', { route }, 'REMOTE_HUB_SIBLING_TX_FORBIDDEN');
    for (const nestedType of [
      'crossJurisdictionForceSiblingDispute',
      'admitCrossJurisdictionBookOrder',
      'removeCrossJurisdictionBookOrder',
      'crossJurisdictionFillNotice',
      'crossPullClose',
      'materializeCrossJurisdictionSwap',
      'requestCrossJurisdictionClear',
    ]) reject(nestedType, { orderId: route.orderId }, 'REMOTE_INTRA_RUNTIME_TX_FORBIDDEN');
  });
});
