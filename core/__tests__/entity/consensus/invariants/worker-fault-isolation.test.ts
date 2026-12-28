import { expect, test } from 'bun:test';
import { getEntityFrameShapeError } from '../../../../entity/consensus/frame/application';
import { materializeEntityInfraContext } from '../../../../entity/consensus/proposal/infra-context';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { initCrontab } from '../../../../entity/scheduler';
import { MalformedEntityFrameInputError } from '../../../../entity/tx/processing/invariant-errors';
import { accountTxAdmissionError, AccountTxAdmissionError } from '../../../../account/tx/admission-policy';
import { runAccountAuthorityEntityStage } from '../../../../entity/consensus/account/execution-stage';
import { createEmptyEnv } from '../../../../runtime';
import type { ConsensusConfig, EntityState } from '../../../../entity/types';
import type { AccountReplica } from '../../../../types/account';

const makeState = (entityId: string): EntityState => createEntityFrameCandidateState({
  entityId,
  height: 0,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [entityId],
    shares: { [entityId]: 1n },
  } as ConsensusConfig,
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: { name: 'F5 Entity', isHub: false, avatar: '', bio: '', website: '' },
  entityEncryptionPublicKey: `0x${'00'.repeat(32)}`,
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  crontabState: initCrontab(),
});

test('getEntityFrameShapeError rejects accountInput with wrong toEntityId or self sender (Neon F5)', async () => {
  const owner = `0x${'11'.repeat(32)}`;
  const peer = `0x${'22'.repeat(32)}`;
  const other = `0x${'33'.repeat(32)}`;
  const state = makeState(owner);
  const env = createEmptyEnv();
  const replica = { entityId: owner, signerId: owner, state, mempool: [], isHub: false } as never;
  const context = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });

  expect(getEntityFrameShapeError(state, context, [{
    type: 'accountInput',
    data: { kind: 'ack_frame', fromEntityId: peer, toEntityId: other },
  } as never])).toBe('ACCOUNT_INPUT_RECIPIENT_MISMATCH');

  expect(getEntityFrameShapeError(state, context, [{
    type: 'accountInput',
    data: { kind: 'ack_frame', fromEntityId: owner, toEntityId: owner },
  } as never])).toBe('ACCOUNT_INPUT_SELF_SENDER');
});

test('AccountAuthorityEntityStage rejects mismatched inbound participants before worker dispatch (Neon F5) and inadmissible local AccountTx before Stage-3 worker (Neon F12)', async () => {
  const owner = `0x${'11'.repeat(32)}`;
  const peer = `0x${'22'.repeat(32)}`;
  const other = `0x${'33'.repeat(32)}`;
  const state = makeState(owner);
  let workerCalls = 0;
  const host: { accountAuthorityEntityStage?: import('../../../../entity/runtime-context').AccountAuthorityEntityStageCapability } = {};
  const fakeProvider = {
    beginEntityAccountFrame: async () => { workerCalls += 1; throw new Error('WORKER_MUST_NOT_RUN'); },
    applyAccountInbound: async () => { workerCalls += 1; throw new Error('WORKER_MUST_NOT_RUN'); },
    applyAccountOutbound: async () => { workerCalls += 1; throw new Error('WORKER_MUST_NOT_RUN'); },
    discardEntityFrameAttempt: async () => {},
    discardFrame: async () => {},
  };
  const peerAccount = {
    proofHeader: { fromEntity: owner, toEntity: peer },
    currentHeight: 0,
    currentFrame: { height: 0 },
    mempool: [],
    state: { deltas: new Map(), locks: new Map(), swapOffers: new Map() },
  } as unknown as AccountReplica;

  // F5: mismatched toEntityId for an existing counterparty must throw MalformedEntityFrameInputError with ACCOUNT_INPUT_PARTY_MISMATCH before worker call.
  await runAccountAuthorityEntityStage(host, {
    ownerEntityId: owner,
    ownerSignerId: owner,
    provider: fakeProvider as never,
    occurrence: { kind: 'runtime-input', inputIndex: 0 },
    deferProposal: false,
  }, async () => {
    const stage = host.accountAuthorityEntityStage!;
    let caughtF5: unknown;
    try {
      await stage.beginEntityAccountFrame({
        ownerEntityId: owner as never,
        entityState: state,
        entityTxs: [{
          type: 'accountInput',
          data: { kind: 'ack_frame', fromEntityId: peer, toEntityId: other },
        } as never],
        accounts: new Map([[peer, peerAccount]]),
        accountForWrite: (id: string) => id === peer ? peerAccount : undefined,
        createInboundAccount: () => { throw new Error('UNEXPECTED_CREATE'); },
        entityTimestamp: 1_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        needShardRoot: false,
      } as never);
    } catch (error) {
      caughtF5 = error;
    }
    expect(caughtF5).toBeInstanceOf(MalformedEntityFrameInputError);
    expect((caughtF5 as Error).message).toContain('ACCOUNT_INPUT_PARTY_MISMATCH');
    expect(workerCalls).toBe(0);

    // F12: inadmissible local AccountTx (policyVersion > MAX_SAFE_INTEGER) must fail on main thread before Stage-3 worker.
    const badLocalTx = {
      type: 'rebalance_policy' as const,
      data: { tokenId: 1, policyVersion: Number.MAX_SAFE_INTEGER + 1, baseFee: 0n, liquidityFeeBps: 0n, gasFee: 0n },
    };
    expect(accountTxAdmissionError(badLocalTx as never)).toBeDefined();
    await expect(stage.executeAccountInput({
      account: peerAccount,
      input: { kind: 'enqueue', txs: [badLocalTx as never] },
    } as never)).rejects.toBeInstanceOf(AccountTxAdmissionError);
    expect(workerCalls).toBe(0);
  });
});
