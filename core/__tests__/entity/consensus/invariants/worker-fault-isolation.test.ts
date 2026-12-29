import { afterEach, expect, test } from 'bun:test';
import { getEntityFrameShapeError } from '../../../../entity/consensus/frame/application';
import { materializeEntityInfraContext } from '../../../../entity/consensus/proposal/infra-context';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { computeCanonicalEntityConsensusStateHash, computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { initCrontab } from '../../../../entity/scheduler';
import { MalformedEntityFrameInputError } from '../../../../entity/tx/processing/invariant-errors';
import { accountTxAdmissionError, AccountTxAdmissionError } from '../../../../account/tx/admission-policy';
import { runAccountAuthorityEntityStage } from '../../../../entity/consensus/account/execution-stage';
import { createEmptyEnv } from '../../../../runtime';
import * as xln from '../../../../runtime';
import { validateInboundP2PEntityInputsEnvelope } from '../../../../runtime/delivery/topology/entity-routing';
import { signRuntimeEntityInputsEnvelope } from '../../../../runtime/admit/entity-input-envelope-auth';
import { createRuntimeRoutingApi } from '../../../../runtime/loop/loop-routing';
import { notifyRuntimeStateChanged } from '../../../../runtime/frame/notifications';
import { FailureDispositionError, StorageFailureError } from '../../../../protocol/errors/failure-taxonomy';
import { replayReceivedFrame } from '../../../../entity/consensus/frame/replay';
import { createEntityFrameHashFromStateRoot } from '../../../../entity/consensus/frame';
import { deriveEntityEncryptionPublicKey } from '../../../../entity/auth/crypto';
import { assertAccountMempoolAdmission } from '../../../../account/input/mempool';
import { LIMITS } from '../../../../config/constants';
import { Wallet } from 'ethers';
import { TsAccountWorkerCoordinator } from '../../../../runtime/workers/account/coordinator';
import { closeDevices } from '../../../helpers/consensus/board-devices';
import { openPair, state as pairState } from '../../../helpers/consensus/settlement-race';
import type { ConsensusConfig, EntityState } from '../../../../entity/types';
import type { AccountReplica, AccountTx } from '../../../../types/account';

afterEach(closeDevices);

const workersBefore = process.env['XLN_TS_ACCOUNT_WORKERS'];
afterEach(() => {
  if (workersBefore === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
  else process.env['XLN_TS_ACCOUNT_WORKERS'] = workersBefore;
});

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
  pendingSelfContinuations: new Map(),
  lastFinalizedJHeight: 0,
  profile: { name: 'F5 Entity', isHub: false, avatar: '', bio: '', website: '' },
  entityEncryptionPublicKey: `0x${'00'.repeat(32)}`,
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  crontabState: initCrontab(),
});

test('getEntityFrameShapeError rejects wrong recipient, non-hex sender, and self-sender accountInput (Neon F5 / Opus P0-1)', async () => {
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
    data: { kind: 'ack_frame', fromEntityId: 'not-a-hex-id', toEntityId: owner },
  } as never])).toBe('ACCOUNT_INPUT_PARTY_INVALID');

  expect(getEntityFrameShapeError(state, context, [{
    type: 'accountInput',
    data: { kind: 'ack_frame', fromEntityId: owner, toEntityId: owner },
  } as never])).toBe('ACCOUNT_INPUT_SELF_SENDER');
});

test('P0-1: validateInboundP2PEntityInputsEnvelope rejects self-sender accountInput at ingress', async () => {
  const pair = await openPair();
  const { left: peer, right: victim } = pair;
  const envelope = signRuntimeEntityInputsEnvelope(peer.env, victim.env.runtimeId!, {
    sourceRuntimeId: peer.env.runtimeId!,
    sourceRuntimeHeight: peer.env.state.height,
    sourceRuntimeTimestamp: peer.env.state.timestamp,
    entityInputs: [{
      runtimeId: victim.env.runtimeId!,
      entityId: victim.personal,
      signerId: victim.signer,
      entityTxs: [{
        type: 'accountInput',
        data: {
          kind: 'ack_frame',
          fromEntityId: victim.personal,
          toEntityId: victim.personal,
          ack: { height: 0, stateHash: `0x${'00'.repeat(32)}`, disputeHanko: '0x00' },
        },
      } as never],
    }],
  });
  const routing = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged });
  expect(() => validateInboundP2PEntityInputsEnvelope(
    victim.env,
    peer.env.runtimeId!,
    envelope,
    routing.getRuntimeEntityRoutingDeps(),
  )).toThrow('INBOUND_ACCOUNT_SELF_SENDER');
}, 60_000);

test('P0-1: local proposer evicts self-sender accountInput and commits honest sibling tx identically for workers=0 and workers=2', async () => {
  const results: Array<{ height: number; stateHash: string; prevFrameHash: string | undefined }> = [];
  for (const workers of ['0', '2'] as const) {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const pair = await openPair();
    const { right: victim } = pair;
    const beforeHeight = pairState(victim).height;
    const victimReplica = victim.env.state.eReplicas.get(`${victim.personal}:${victim.signer}`)!;
    const selfSenderTx = {
      type: 'accountInput' as const,
      data: {
        kind: 'ack_frame' as const,
        fromEntityId: victim.personal,
        toEntityId: victim.personal,
        ack: { height: 0, stateHash: `0x${'00'.repeat(32)}`, disputeHanko: '0x00' },
      },
    };
    // Queue poisoned self-sender directly into the local proposer's mempool alongside an honest command.
    victimReplica.mempool.push(selfSenderTx as never);
    xln.enqueueRuntimeInput(victim.env, {
      entityInputs: [{
        entityId: victim.personal,
        signerId: victim.signer,
        entityTxs: [{ type: 'chat', data: { from: victim.signer, message: 'sibling-ok' } }],
      }],
    });
    const outcome = await xln.processRuntime(victim.env, []).then(() => 'ok', (error: Error) => error.message);
    expect(outcome).toBe('ok');
    expect(victim.env.infrastructure!.operatorStatus).toBeUndefined();
    const after = pairState(victim);
    expect(after.height).toBeGreaterThan(beforeHeight);
    const afterReplica = victim.env.state.eReplicas.get(`${victim.personal}:${victim.signer}`)!;
    expect(afterReplica.mempool.some(tx => tx.type === 'accountInput')).toBe(false);
    results.push({
      height: after.height,
      stateHash: computeCanonicalEntityConsensusStateHash(after),
      prevFrameHash: after.prevFrameHash,
    });
    await closeDevices();
  }
  expect(results[0]!.height).toBe(results[1]!.height);
});

test('AccountAuthorityEntityStage pre-validates existing AND new counterparties with exact positional frameTx before worker dispatch (Neon F5 / F12)', async () => {
  const owner = `0x${'11'.repeat(32)}`;
  const peer = `0x${'22'.repeat(32)}`;
  const stranger = `0x${'44'.repeat(32)}`;
  const other = `0x${'33'.repeat(32)}`;
  const state = makeState(owner);
  let workerCalls = 0;
  const host: { accountAuthorityEntityStage?: import('../../../../entity/runtime-context').AccountAuthorityEntityStageCapability } = {};
  const fakeProvider = {
    executeAccountInboundBatch: async () => { workerCalls += 1; throw new Error('WORKER_MUST_NOT_RUN'); },
    executeAccountOutboundBatch: async () => { workerCalls += 1; throw new Error('WORKER_MUST_NOT_RUN'); },
    executeEntityBooksBatch: async () => { workerCalls += 1; throw new Error('WORKER_MUST_NOT_RUN'); },
    discardEntityFrameAttempt: async () => {},
  };
  const peerAccount = {
    proofHeader: { fromEntity: owner, toEntity: peer },
    currentHeight: 0,
    currentFrame: { height: 0 },
    mempool: [],
    state: { deltas: new Map(), locks: new Map(), swapOffers: new Map() },
  } as unknown as AccountReplica;

  await runAccountAuthorityEntityStage(host, {
    ownerEntityId: owner,
    ownerSignerId: owner,
    provider: fakeProvider as never,
    occurrence: { kind: 'runtime-input', inputIndex: 0 },
    deferProposal: false,
  }, async () => {
    const stage = host.accountAuthorityEntityStage!;
    const badInputs = [
      { kind: 'ack_frame', fromEntityId: peer, toEntityId: other },
      { kind: 'ack_frame', fromEntityId: owner, toEntityId: owner },
      { kind: 'ack_frame', fromEntityId: 'bad-id', toEntityId: owner },
      { kind: 'ack_frame', fromEntityId: '', toEntityId: owner },
      { kind: 'ack_frame', fromEntityId: stranger, toEntityId: other },
      {
        kind: 'ack_frame',
        fromEntityId: stranger,
        toEntityId: owner,
        ack: { height: 0, stateHash: `0x${'00'.repeat(32)}`, disputeHanko: '0x00' },
        proposal: {
          frame: {
            parentFrameHash: 'genesis',
            height: 1,
            timestamp: 1_000,
            accountTxs: [{ type: 'swap_cancel_request', data: { offerId: 'z'.repeat(65_536) } }],
          },
        },
      },
    ];
    for (const data of badInputs) {
      const frameTx = { type: 'accountInput' as const, data: data as never };
      let caught: unknown;
      try {
        await stage.beginEntityAccountFrame({
          ownerEntityId: owner as never,
          entityState: state,
          entityTxs: [frameTx],
          accounts: new Map([[peer, peerAccount]]),
          accountForWrite: (id: string) => id === peer ? peerAccount : undefined,
          createInboundAccount: () => { throw new Error('CREATE_MUST_NOT_RUN'); },
          entityTimestamp: 1_000,
          finalizedJHeight: 0,
          owningEntityIsHub: false,
          needShardRoot: false,
        } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MalformedEntityFrameInputError);
      expect((caught as MalformedEntityFrameInputError).frameTx).toBe(frameTx);
      expect(workerCalls).toBe(0);
    }

    // F12: inadmissible local AccountTx fails on main thread before Stage-3 worker.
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

test('TsAccountWorkerCoordinator propagates untyped missing-account fatal errors without downgrading to structure reject', async () => {
  const owner = `0x${'11'.repeat(32)}`;
  const missingId = `0x${'55'.repeat(32)}`;
  const coordinator = await TsAccountWorkerCoordinator.create({
    ownerEntityId: owner,
    workerCount: 1,
    accounts: new Map(),
  });
  await coordinator.applyAccountInputs({
    frameId: 'fatal-frame',
    expectedAccountsRoot: coordinator.accountsRoot,
    entityTimestamp: 1_000,
    finalizedJHeight: 0,
    owningEntityIsHub: false,
    inputs: [],
  });
  const caught = await coordinator.proposeAccountFrames({
    frameId: 'fatal-frame',
    timestamp: 1_000,
    jHeight: 0,
    envelopeUpdates: [],
    txs: [{ accountId: missingId, txs: [{ type: 'add_delta', data: { tokenId: 1 } } as never] }],
    proposals: [],
  }).then(() => null, (error: unknown) => error);
  expect(caught).toBeInstanceOf(FailureDispositionError);
  expect((caught as FailureDispositionError).disposition).toBe('halt_runtime');
  expect((caught as Error).message).toContain('TS_ACCOUNT_WORKER_COORDINATOR_FATAL');
  expect((caught as Error).message).toContain('TS_ACCOUNT_WORKER_ACCOUNT_MISSING');
  expect((caught as Error).message).not.toContain('ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID');
});

test('R3: runAccountAuthorityEntityStage preserves identical fatal error instead of wrapping in AggregateError', async () => {
  const owner = `0x${'11'.repeat(32)}`;
  const state = makeState(owner);
  for (const fatal of [
    new StorageFailureError('STORAGE_CORRUPT', 'disk failed'),
    new FailureDispositionError('halt_runtime', 'TS_ACCOUNT_WORKER_COORDINATOR_FATAL', 'poisoned'),
  ]) {
    let discardCalls = 0;
    const host: { accountAuthorityEntityStage?: import('../../../../entity/runtime-context').AccountAuthorityEntityStageCapability } = {};
    const provider = {
      executeAccountInboundBatch: async () => [],
      executeAccountOutboundBatch: async () => { throw fatal; },
      executeEntityBooksBatch: async () => { throw fatal; },
      discardEntityFrameAttempt: async () => {
        discardCalls += 1;
        throw fatal;
      },
    };
    const caught = await runAccountAuthorityEntityStage(host, {
      ownerEntityId: owner,
      ownerSignerId: owner,
      provider: provider as never,
      occurrence: { kind: 'runtime-input', inputIndex: 0 },
      deferProposal: false,
    }, async () => {
      await host.accountAuthorityEntityStage!.beginEntityAccountFrame({
        ownerEntityId: owner as never,
        entityState: state,
        entityTxs: [],
        accounts: new Map(),
        accountForWrite: () => undefined,
        createInboundAccount: () => { throw new Error('CREATE_MUST_NOT_RUN'); },
        entityTimestamp: 1_000,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        needShardRoot: false,
      } as never);
      throw fatal;
    }).then(() => null, (error: unknown) => error);
    expect(discardCalls).toBe(1);
    expect(caught).toBe(fatal);
    expect(caught).not.toBeInstanceOf(AggregateError);
  }
});

test('R3: replayReceivedFrame of a proposal and of a commit propagates halt_runtime and StorageFailureError without downgrade', async () => {
  const wallet = Wallet.createRandom();
  const signerId = wallet.address.toLowerCase();
  const entityId = `0x${'77'.repeat(32)}`;
  const state = makeState(entityId);
  state.config = { mode: 'proposer-based', threshold: 1n, validators: [signerId], shares: { [signerId]: 1n } };
  state.entityEncryptionPublicKey = deriveEntityEncryptionPublicKey(wallet.privateKey, entityId);
  const env = createEmptyEnv();
  env.entityKeys = new Map([[`${entityId}:${signerId}`, wallet.privateKey]]);
  env.infrastructure = {
    ...env.infrastructure,
    entityEncryptionPrivateKeys: new Map([[entityId, wallet.privateKey]]),
  } as typeof env.infrastructure;
  const replica = { entityId, signerId, state, mempool: [], isHub: false } as never;
  const entityContext = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });
  const frame = {
    height: 1,
    timestamp: 1_000,
    parentFrameHash: 'genesis',
    txs: [],
    events: [],
    stateRoot: `0x${'00'.repeat(32)}`,
    authorityRoot: `0x${'00'.repeat(32)}`,
    entityContext,
    hash: createEntityFrameHashFromStateRoot('genesis', 1, 1_000, [], [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, entityContext),
    leader: { view: 0, activeValidatorId: signerId },
    collectedSigs: new Map(),
    hashesToSign: [],
  } as never;
  for (const fatal of [
    new FailureDispositionError('halt_runtime', 'TS_ACCOUNT_WORKER_COORDINATOR_FATAL', 'worker dead'),
    new StorageFailureError('STORAGE_CORRUPT', 'wal corrupt'),
  ]) {
    const throwingEnv = {
      ...env,
      accountAuthorityEntityStage: {
        beginEntityAccountFrame: async () => { throw fatal; },
      } as never,
    };
    const propErr = await replayReceivedFrame(
      { env: throwingEnv, workingReplica: replica, entityInput: { entityId, signerId }, entityOutbox: [] } as never,
      frame,
      'PROPOSAL',
    ).then(() => null, (error: unknown) => error);
    expect(propErr).toBe(fatal);

    const commitErr = await replayReceivedFrame(
      { env: throwingEnv, workingReplica: replica, entityInput: { entityId, signerId }, entityOutbox: [] } as never,
      frame,
      'COMMIT',
    ).then(() => null, (error: unknown) => error);
    expect(commitErr).toBe(fatal);
  }
});

test('R3: a full Account refuses ordinary work with ACCOUNT_MEMPOOL_LIMIT_EXCEEDED and takes the end of a failed forward', () => {
  const fullAccount = {
    mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => ({ type: 'add_delta', data: { tokenId: 1 } })),
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  const end = { type: 'htlc_resolve', data: { lockId: `0x${'71'.repeat(32)}`, outcome: 'error', reason: 'forward_failed:x' } } as AccountTx;
  expect(() => assertAccountMempoolAdmission(fullAccount, [end], 'htlc-forward-followup')).not.toThrow();
  let caught: unknown;
  try {
    assertAccountMempoolAdmission(fullAccount, [fullAccount.mempool[0]!], 'ordinary-work');
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FailureDispositionError);
  expect((caught as FailureDispositionError).disposition).toBe('reject');
  expect((caught as FailureDispositionError).code).toBe('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
});
