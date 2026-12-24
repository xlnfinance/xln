import { describe, expect, test } from 'bun:test';

import { buildPaymentRuntimeInput } from '../../../node/api/payments/command';
import { calculateDirectionalFeePPM } from '../../../pathfinding/fees';
import { calculateRequiredInboundForDesiredForward } from '../../../protocol/htlc/utils';
import {
  quotePaymentCandidateRoutes,
  quoteRequiredInboundForForward,
} from '../../../../frontend/src/lib/components/Entity/payments/runtime/payment-route-quote';
import {
  getDirectionalEdgeCapacity,
  quoteHop,
  type DeriveDeltaFn,
  type LocalReplicaLike,
} from '../../../../frontend/src/lib/components/Entity/payment-routing';
import type { Profile as GossipProfile } from '../../../entity/profile';
import type { Delta, DerivedDelta } from '../../../types/account';

const derivedWithOutCapacity: DeriveDeltaFn = (delta): DerivedDelta => ({
  delta: 0n,
  collateral: 0n,
  inCollateral: 0n,
  outCollateral: 0n,
  inOwnCredit: 0n,
  outPeerCredit: 0n,
  inAllowance: 0n,
  outAllowance: 0n,
  totalCapacity: delta.leftCreditLimit,
  ownCreditLimit: delta.leftCreditLimit,
  peerCreditLimit: 0n,
  inCapacity: delta.leftCreditLimit,
  outCapacity: delta.leftCreditLimit,
  outOwnCredit: delta.leftCreditLimit,
  inPeerCredit: 0n,
  peerCreditUsed: 0n,
  ownCreditUsed: 0n,
  outTotalHold: 0n,
  inTotalHold: 0n,
  ascii: '',
});

const deltaWithCapacity = (capacity: bigint): Delta => ({
  tokenId: 1,
  collateral: 0n,
  ondelta: 0n,
  offdelta: 0n,
  leftCreditLimit: capacity,
  rightCreditLimit: 0n,
  leftAllowance: 0n,
  rightAllowance: 0n,
  leftHold: 0n,
  rightHold: 0n,
});

const replicaWithAccount = (
  leftEntity: string,
  rightEntity: string,
  capacity: bigint,
): LocalReplicaLike => ({
  state: {
    accounts: new Map([[rightEntity, {
      leftEntity,
      rightEntity,
      deltas: new Map([[1, deltaWithCapacity(capacity)]]),
    }]]),
  },
});

describe('shared payment command helpers', () => {
  test('builds the exact conditional PaymentPanel RuntimeInput shape', () => {
    const route = {
      path: ['alice', 'hub', 'bob'],
      hops: [
        { from: 'alice', to: 'hub', fee: 0n, feePPM: 0 },
        { from: 'hub', to: 'bob', fee: 11n, feePPM: 10_000 },
      ],
      totalFee: 11n,
      senderAmount: 1_011n,
      recipientAmount: 1_000n,
    };

    expect(buildPaymentRuntimeInput({
      entityId: 'alice',
      signerId: 'alice-signer',
      targetEntityId: 'bob',
      tokenId: 1,
      deliveryMode: 'instant',
      description: '  invoice  ',
      route,
    })).toEqual({
      runtimeTxs: [],
      entityInputs: [{
        entityId: 'alice',
        signerId: 'alice-signer',
        entityTxs: [{
          type: 'htlcPayment',
          data: {
            targetEntityId: 'bob',
            tokenId: 1,
            amount: 1_000n,
            maxSenderDebit: 1_011n,
            route: route.path,
            deliveryMode: 'instant',
            description: 'invoice',
          },
        }],
      }],
      jInputs: [],
    });
  });

  test('rejects a stale route instead of replacing the intended recipient', () => {
    expect(() => buildPaymentRuntimeInput({
      entityId: 'alice', signerId: 'alice-signer', targetEntityId: 'carol',
      tokenId: 1, deliveryMode: 'instant', description: '',
      route: { path: ['alice', 'bob'], totalFee: 0n, senderAmount: 10n, recipientAmount: 10n },
    })).toThrow('Payment route endpoints mismatch');
  });

  test('preserves direct and trusted route admission rules', () => {
    const directRoute = {
      path: ['alice', 'bob'],
      hops: [{ from: 'alice', to: 'bob', fee: 0n, feePPM: 0 }],
      totalFee: 0n,
      senderAmount: 1_000n,
      recipientAmount: 1_000n,
    };
    expect(buildPaymentRuntimeInput({
      entityId: 'alice',
      signerId: 'alice-signer',
      targetEntityId: 'bob',
      tokenId: 1,
      deliveryMode: 'direct',
      description: '',
      route: directRoute,
    }).entityInputs[0]?.entityTxs?.[0]).toEqual({
      type: 'directPayment',
      data: {
        targetEntityId: 'bob',
        tokenId: 1,
        amount: 1_000n,
        route: directRoute.path,
        deliveryMode: 'direct',
      },
    });
    const trusted = (path: string[]) => buildPaymentRuntimeInput({
      entityId: 'alice',
      signerId: 'alice-signer',
      targetEntityId: 'bob',
      tokenId: 1,
      deliveryMode: 'trusted',
      description: '',
      route: { path, recipientAmount: 1_000n, senderAmount: 1_001n, totalFee: 1n },
    });
    expect(trusted(['alice', 'hub', 'bob']).entityInputs[0]?.entityTxs?.[0]?.data).toMatchObject({
      amount: 1_000n, senderAmount: 1_001n, trustedGatewayEntityId: 'hub',
    });
    expect(() => trusted(['alice', 'hub', 'hub-2', 'bob'])).toThrow('Trusted delivery requires exactly one gateway');
  });

  test('quotes intermediary fees backward and rejects insufficient hop capacity', () => {
    const replicaMap = new Map<string, LocalReplicaLike>([
      ['alice:signer', replicaWithAccount('alice', 'hub', 2_000n)],
      ['hub:signer', replicaWithAccount('hub', 'bob', 2_000n)],
    ]);
    const common = {
      paths: [['alice', 'hub', 'bob']],
      canonicalIds: new Map<string, string>(),
      replicaMap,
      profiles: [],
      deriveDelta: derivedWithOutCapacity,
      tokenId: 1,
      recipientAmount: 1_000n,
      defaultUnknownHopFeePPM: 100_000,
    };

    expect(quoteRequiredInboundForForward(1_000n, 100_000, 7n)).toBe(1_118n);
    // Parity with core calculateRequiredInboundForDesiredForward when baseFee exceeds desiredForward.
    expect(quoteRequiredInboundForForward(100n, 2_000, 100_000n)).toBe(
      calculateRequiredInboundForDesiredForward(100n, 2_000, 100_000n),
    );
    // Balanced channel (out=2_000, in=2_000 -> 50% utilization) gets the canonical +50% directional fee uplift.
    const expectedFeePPM = calculateDirectionalFeePPM(100_000, 2_000n, 2_000n);
    const expectedInbound = calculateRequiredInboundForDesiredForward(1_000n, expectedFeePPM, 0n);
    expect(expectedFeePPM).toBe(150_000);
    expect(quotePaymentCandidateRoutes(common)).toEqual([{
      path: ['alice', 'hub', 'bob'],
      hops: [
        { from: 'alice', to: 'hub', fee: 0n, feePPM: 0 },
        { from: 'hub', to: 'bob', fee: expectedInbound - 1_000n, feePPM: expectedFeePPM },
      ],
      totalFee: expectedInbound - 1_000n,
      senderAmount: expectedInbound,
      recipientAmount: 1_000n,
    }]);

    replicaMap.set('hub:signer', replicaWithAccount('hub', 'bob', 999n));
    expect(quotePaymentCandidateRoutes(common)).toEqual([]);
  });

  test('prefers authoritative local capacity over stale gossip and applies directional fee uplift', () => {
    const deriveAsymmetric: DeriveDeltaFn = (delta): DerivedDelta => ({
      ...derivedWithOutCapacity(delta, true),
      outCapacity: delta.leftCreditLimit,
      inCapacity: delta.rightCreditLimit,
    });
    const depletedLocal: LocalReplicaLike = {
      state: {
        accounts: new Map([['hub', {
          leftEntity: 'alice',
          rightEntity: 'hub',
          deltas: new Map([[1, { ...deltaWithCapacity(0n), leftCreditLimit: 0n, rightCreditLimit: 5_000n }]]),
        }]]),
      },
    };
    const partialLocal: LocalReplicaLike = {
      state: {
        accounts: new Map([['hub', {
          leftEntity: 'alice',
          rightEntity: 'hub',
          deltas: new Map([[1, { ...deltaWithCapacity(500n), leftCreditLimit: 500n, rightCreditLimit: 1_500n }]]),
        }]]),
      },
    };
    const staleGossip: GossipProfile[] = [{
      entityId: 'alice',
      entityEncryptionPublicKey: '',
      name: 'Alice',
      avatar: '',
      bio: '',
      website: '',
      lastUpdated: 1,
      runtimeId: '',
      runtimeEncPubKey: '',
      publicAccounts: [],
      wsUrl: null,
      relays: [],
      metadata: { isHub: false, routingFeePPM: 1_000, baseFee: 0n },
      accounts: [{
        counterpartyId: 'hub',
        tokenCapacities: [{ tokenId: 1, outCapacity: 10_000n, inCapacity: 0n }],
      }],
    } as GossipProfile];

    // Stale gossip claiming 10_000n cannot resurrect a depleted local channel (0n).
    expect(getDirectionalEdgeCapacity(
      new Map([['alice:signer', depletedLocal]]),
      staleGossip,
      deriveAsymmetric,
      'alice',
      'hub',
      1,
    )).toBe(0n);

    // Partial local channel (out=500, in=1500) caps at 500n and uplifts feePPM from 1000 to 1500 (+50% cap).
    const hop = quoteHop(
      new Map([['alice:signer', partialLocal]]),
      staleGossip,
      deriveAsymmetric,
      'alice',
      'hub',
      1,
      500n,
      100,
    );
    expect(hop?.outCap).toBe(500n);
    expect(hop?.feePPM).toBe(1_500);
  });
});
