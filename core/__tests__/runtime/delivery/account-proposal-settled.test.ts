import { describe, expect, test } from 'bun:test';

import { accountProposalSettledBySender } from '../../../runtime/delivery/identity';
import { pruneSettledOutputs } from '../../../runtime/delivery/pending';
import { dispatchEntityOutputs } from '../../../runtime/delivery/dispatch';
import { planEntityOutputs } from '../../../runtime/delivery/plan';
import { deliveryAccepted } from '../../../protocol/payments/delivery-result';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { createEmptyEnv } from '../../../runtime';
import { entity, makeAccount, registerTestSigner } from '../../helpers/cross-j';
import type { AccountFrame, AccountReplica } from '../../../types/account';
import type { RuntimeReplica, RoutedEntityInput } from '../../../runtime/types';

const FROM = entity('11');
const TO = entity('22');

const accountFrame = (height: number, stateHash: string): AccountFrame => ({
  height,
  timestamp: 1,
  jHeight: 0,
  accountTxs: [],
  prevFrameHash: `0x${'ab'.repeat(32)}`,
  accountStateRoot: `0x${'00'.repeat(32)}`,
  deltas: [],
  stateHash,
  byLeft: true,
});

const withAccount = (account: AccountReplica): RuntimeReplica => ({
  state: {
    eReplicas: new Map([[`${account.proofHeader.fromEntity}:s`, {
      entityId: account.proofHeader.fromEntity,
      signerId: 's',
      state: {
        accounts: PersistentEntityAccountMap.fromMap(
          new Map([[account.proofHeader.toEntity, account]]),
          account.proofHeader.fromEntity,
          computeEntityAccountValueHash,
        ),
      },
    }]]),
  },
} as unknown as RuntimeReplica);

const routedAccountInput = (
  account: AccountReplica,
  data: RoutedEntityInput['entityTxs'] extends (infer Tx)[] | undefined
    ? Tx extends { type: 'accountInput'; data: infer Data } ? Data : never
    : never,
): RoutedEntityInput => ({
  entityId: account.proofHeader.toEntity,
  signerId: 's',
  entityTxs: [{ type: 'accountInput', data }],
});

describe('account proposal outbox settlement', () => {
  test('keeps a bundled ack_frame after the successor pending frame is gone', () => {
    const live = makeAccount(FROM, TO);
    live.currentHeight = 11;
    live.currentFrame = accountFrame(11, `0x${'11'.repeat(32)}`);
    const env = withAccount(live);
    const proposal = accountFrame(12, `0x${'12'.repeat(32)}`);
    const output = routedAccountInput(live, {
      kind: 'ack_frame',
      fromEntityId: FROM,
      toEntityId: TO,
      domain: { ...live.state.domain },
      disputeConfig: { ...live.state.disputeConfig },
      ack: { height: 11, frameHash: live.currentFrame.stateHash, frameHanko: `0x${'aa'.repeat(65)}` },
      proposal: { frame: proposal, frameHanko: `0x${'bb'.repeat(65)}` },
    });

    expect(accountProposalSettledBySender(env, output)).toBe(false);
    expect(pruneSettledOutputs(env, [output])).toEqual([output]);

    // The peer signed height 12, so it already holds the ACK for 11.
    const passed = { ...makeAccount(FROM, TO), currentHeight: 12 };
    expect(pruneSettledOutputs(withAccount(passed), [output])).toEqual([]);
  });

  test('drops a proposal-only output once the sender no longer holds that pending frame', () => {
    const live = makeAccount(FROM, TO);
    live.currentHeight = 11;
    live.currentFrame = accountFrame(11, `0x${'11'.repeat(32)}`);
    const env = withAccount(live);
    const proposal = accountFrame(12, `0x${'12'.repeat(32)}`);
    const output = routedAccountInput(live, {
      kind: 'ack_frame',
      fromEntityId: FROM,
      toEntityId: TO,
      domain: { ...live.state.domain },
      disputeConfig: { ...live.state.disputeConfig },
      proposal: { frame: proposal, frameHanko: `0x${'bb'.repeat(65)}` },
    });

    expect(accountProposalSettledBySender(env, output)).toBe(true);
    expect(pruneSettledOutputs(env, [output])).toEqual([]);
  });

  test('drops the proposal of an Account that froze for a dispute', () => {
    const live = makeAccount(FROM, TO);
    live.currentHeight = 11;
    live.currentFrame = accountFrame(11, `0x${'11'.repeat(32)}`);
    const frame = accountFrame(12, `0x${'12'.repeat(32)}`);
    const input = {
      kind: 'ack_frame' as const,
      fromEntityId: FROM,
      toEntityId: TO,
      domain: { ...live.state.domain },
      disputeConfig: { ...live.state.disputeConfig },
      proposal: { frame, frameHanko: `0x${'bb'.repeat(65)}` },
    };
    live.pendingFrame = frame;
    live.pendingAccountInput = input;
    const output = routedAccountInput(live, input);

    expect(pruneSettledOutputs(withAccount(live), [output])).toEqual([output]);
    expect(pruneSettledOutputs(withAccount({ ...live, status: 'dispute_preparing' }), [output])).toEqual([]);
  });

  test('fails loudly instead of pruning a proposal whose source Account vanished', () => {
    const live = makeAccount(FROM, TO);
    const proposal = accountFrame(12, `0x${'12'.repeat(32)}`);
    const output = routedAccountInput(live, {
      kind: 'ack_frame',
      fromEntityId: FROM,
      toEntityId: TO,
      domain: { ...live.state.domain },
      disputeConfig: { ...live.state.disputeConfig },
      proposal: { frame: proposal, frameHanko: `0x${'bb'.repeat(65)}` },
    });

    expect(() => pruneSettledOutputs({
      runtimeId: 'missing-source-account',
      state: { eReplicas: new Map() },
    } as unknown as RuntimeReplica, [output])).toThrow(
      'ACCOUNT_PROPOSAL_OUTBOX_SOURCE_ACCOUNT_MISSING',
    );
  });

  test('keeps distinct local-entity runtimeOutput authorities separate when batching to the same Hub', () => {
    const hubId = entity('99');
    const sourceA = entity('a1');
    const sourceB = entity('b2');
    const env = createEmptyEnv('rt-batch-authorities');
    const rtLocal = registerTestSigner(env, '1');
    env.runtimeId = rtLocal;
    env.state.height = 7;
    env.state.timestamp = 1234;
    const rtHub = `0x${'22'.repeat(20)}`;
    const hubSigner = `0x${'33'.repeat(20)}`;
    const delivered: Array<{ targetRuntimeId: string; count: number }> = [];
    env.infrastructure = {
      p2p: {
        enqueueEntityInputsDelivery: (targetRuntimeId: string, envelope: { entityInputs: unknown[] }) => {
          delivered.push({ targetRuntimeId, count: envelope.entityInputs.length });
          return {
            ...deliveryAccepted('P2P_ENTITY_INPUT_HANDED_TO_TRANSPORT'),
            transport: 'direct_ws',
          };
        },
      } as never,
    };
    const makePlanned = (sourceEntityId: string, signerByte: string) => ({
      targetRuntimeId: rtHub,
      output: {
        entityId: hubId,
        signerId: hubSigner,
        runtimeId: rtHub,
        sourceRuntimeFrame: { height: 7, timestamp: 1234 },
        entityTxs: [{
          type: 'runtimeOutput' as const,
          data: {
            protocol: 'cross-j' as const,
            sourceEntityId,
            sourceSignerId: `0x${signerByte.repeat(20)}`,
            targetEntityId: hubId,
            entityTxs: [{ type: 'j_broadcast' as const, data: {} }],
          },
        }],
      },
    });

    expect(() =>
      dispatchEntityOutputs(env, [makePlanned(sourceA, 'a1'), makePlanned(sourceB, 'b2')] as never, {
        getP2P: replica => replica.infrastructure?.p2p as never,
        ensureRuntimeInfrastructure: replica => replica.infrastructure ?? {},
        hasLocalSignerForEntity: () => false,
        hasLocalSignerForEntitySigner: () => false,
        resolveRuntimeIdForEntity: () => rtHub,
        resolveRuntimeIdForCrossJurisdictionEntity: () => rtHub,
      } as never),
    ).not.toThrow();
    expect(delivered.reduce((sum, item) => sum + item.count, 0)).toBe(2);
    expect(env.pendingNetworkOutputs).toEqual([]);
  });

  test('ignores a remote peer profile spoofing our own runtimeId instead of halting on ROUTE_STALE_SELF_HINT', () => {
    const remoteEntity = entity('cc');
    const rtVictim = `0x${'44'.repeat(20)}`;
    const rtRealPeer = `0x${'55'.repeat(20)}`;
    const remoteSigner = `0x${'66'.repeat(20)}`;
    const env = {
      runtimeId: rtVictim,
      state: { height: 3, timestamp: 500, eReplicas: new Map() },
      warn: () => {},
    } as unknown as RuntimeReplica;
    const planned = planEntityOutputs(
      env,
      [{
        entityId: remoteEntity,
        signerId: remoteSigner,
        runtimeId: rtRealPeer,
        sourceRuntimeFrame: { height: 3, timestamp: 500 },
        entityTxs: [{ type: 'j_broadcast', data: {} }],
      }],
      {
        getP2P: () => ({
          getVerifiedRuntimeRoute: () => ({ runtimeId: rtVictim, lastUpdated: 999 }),
        }) as never,
        hasLocalSignerForEntity: () => false,
        hasLocalSignerForEntitySigner: () => false,
        resolveRuntimeIdForEntity: () => rtRealPeer,
        resolveRuntimeIdForCrossJurisdictionEntity: () => rtRealPeer,
      } as never,
    );
    expect(planned.remoteOutputs).toHaveLength(1);
    expect(planned.remoteOutputs[0]?.targetRuntimeId).toBe(rtRealPeer);
  });
});
