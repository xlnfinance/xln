import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect } from 'bun:test';
import { keccak256 } from 'ethers';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { createSettlementWorkspaceHash } from '../../../../account/tx/handlers/settlement/transition';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../../helpers/entity-frame';
import { selectSettlementContinuation } from '../../../../entity/consensus/account/settlement-continuation';
import { runAccountAuthorityEntityStage } from '../../../../entity/consensus/account/execution-stage';
import { TsAccountWorkerAuthority } from '../../../../runtime/workers/account';
import { proposeAccountFrame } from '../../../../account/consensus/proposal/propose';
import { applyAccountInput } from '../../../../account/consensus';
import { accountInputFailureMessage } from '../../../../account/consensus/result';
import { computeFrameHash } from '../../../../account/consensus/frame/hash';
import { computeAccountStateRoot } from '../../../../account/commitment/state-root';
import { safeStringify } from '../../../../protocol/serialization';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { buildCollectiveEntityProposalTx } from '../../../../entity/auth/authorization';
import { generateLazyEntityId } from '../../../../entity/factory';
import { handleSettlePropose } from '../../../../entity/tx/handlers/payments/settle';
import { handleR2C } from '../../../../entity/tx/handlers/j-batch/moves/r2c';
import { applyHankoBatchProcessedEvent } from '../../../../entity/tx/j-events-batch';
import { createEmptyBatch, encodeJBatch, initJBatch } from '../../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../../runtime';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import type { EntityState } from '../../../../entity/types';
import { createDefaultDelta } from '../../../../account/state/delta';
import {
  addReplica,
  addr,
  entity,
  makeAccount,
  makeJurisdiction,
  makeState,
  registerTestSigner,
} from '../../../helpers/cross-j';
import { transition, writableAccount, installProofStack } from '../../../helpers/consensus/settlement-transition';
import { LEFT, RIGHT, externalWallet, putDelta, sealWritableAccounts, upsert } from './fixtures';

export function registerWorkspace(test: typeof import('bun:test').test): void {
  test('workspace hash binds parties, revision, ops, modifier side, executor, and memo only', () => {
    const leftView = makeAccount(LEFT, RIGHT);
    const rightView = makeAccount(RIGHT, LEFT);
    const body = {
      revision: 1,
      ops: [{ type: 'r2r' as const, tokenId: 1, amount: 4n }],
      lastModifiedByLeft: true,
      executorIsLeft: false,
      memo: 'canonical',
    };
    const hash = createSettlementWorkspaceHash(leftView.state, body);
    expect(createSettlementWorkspaceHash(rightView.state, body)).toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, { ...body, revision: 2 })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, { ...body, executorIsLeft: true })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, { ...body, memo: 'different' })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, {
      ...body,
      ops: [{ type: 'r2r', tokenId: 1, amount: 5n }],
    })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(makeAccount(entity('01'), RIGHT).state, body)).not.toBe(hash);
  });

  test.each([LEFT, RIGHT])('R2C funds an agreed asset from zero without another settlement handshake (%s)', async self => {
    const peer = self === LEFT ? RIGHT : LEFT;
    const env = createEmptyEnv('first-r2c-funding');
    const state = makeState(self, addr('31'), makeJurisdiction('first-r2c', 31337, 'a1', 'b2'), peer);
    state.reserves.set(1, 100n);
    const account = writableAccount(state, peer);
    account.currentHeight = 1;
    putDelta(account, { ...createDefaultDelta(1), collateral: 0n });
    sealWritableAccounts(state);
    const result = await handleR2C(createEntityFrameCandidateState(state), {
      type: 'r2c', data: { counterpartyId: peer, tokenId: 1, amount: 60n },
    }, env);
    expect(result.newState.jBatchState?.batch.reserveToCollateral).toEqual([
      { tokenId: 1, receivingEntity: self, pairs: [{ entity: peer, amount: 60n }] },
    ]);
    expect(result.newState.reserves.get(1)).toBe(100n);
    expect(result.newState.accounts.get(peer)?.state.deltas.get(1)?.collateral).toBe(0n);
    expect(result.accountTxs).toEqual([]);
    expect(result.newState.settlementContinuations?.get(peer)).toBeUndefined();

    // Rejects unilateral R2C when the token is not yet in signed account deltas
    state.reserves.set(4, 100n);
    const refused = async (from: EntityState, tokenId: number, reason: string) => {
      await expect((async () => handleR2C(createEntityFrameCandidateState(from), {
        type: 'r2c', data: { counterpartyId: peer, tokenId, amount: 60n },
      }, env))()).rejects.toMatchObject({ disposition: 'reject', rejection: `❌ Cannot deposit collateral: ${reason}` });
      expect(from.jBatchState?.batch.reserveToCollateral ?? []).toEqual([]);
    };
    await refused(state, 4, `token 4 is not in signed account deltas with ${peer.slice(-4)}`);

    // Rejects unilateral R2C before the counterparty has signed frame height >= 1
    const unsignedState = makeState(self, addr('31'), makeJurisdiction('first-r2c-unsigned', 31337, 'a1', 'b2'), peer);
    unsignedState.reserves.set(1, 100n);
    putDelta(writableAccount(unsignedState, peer), { ...createDefaultDelta(1), collateral: 0n });
    sealWritableAccounts(unsignedState);
    await refused(unsignedState, 1, `wait for counterparty ${peer.slice(-4)} to sign account before funding`);

    const funded = writableAccount(state, peer);
    funded.currentHeight = 1;
    putDelta(funded, { ...createDefaultDelta(1), collateral: 10n });
    sealWritableAccounts(state);
    const topup = await handleR2C(createEntityFrameCandidateState(state), {
      type: 'r2c', data: { counterpartyId: peer, tokenId: 1, amount: 60n },
    }, env);
    expect(topup.accountTxs).toEqual([]);
    expect(topup.newState.jBatchState?.batch.reserveToCollateral).toEqual([
      { tokenId: 1, receivingEntity: self, pairs: [{ entity: peer, amount: 60n }] },
    ]);
  });

  test('Entity proposal only queues the bilateral transition and does not pre-mutate workspace', async () => {
    const env = createEmptyEnv('settlement-transition-entity-proposal');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = addr('31');
    const rightSigner = addr('32');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);

    const result = await handleSettlePropose(createEntityFrameCandidateState(leftState), {
      type: 'settle_propose',
      data: {
        counterpartyEntityId: RIGHT,
        ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
        executorIsLeft: false,
      },
    }, env, { candidateEffects: [] });

    expect(result.newState.accounts.get(RIGHT)?.state.settlementWorkspace).toBeUndefined();
    expect(result.outputs).toEqual([]);
    expect(result.accountTxs).toHaveLength(1);
    expect(result.accountTxs[0]?.tx).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, executorIsLeft: false },
    });
  });

  test.each([0, 1, 4])('settle_propose retains its withdrawal continuation through the complete Entity frame (workers=%i)', async (workers) => {
    const seed = 'settlement-continuation-frame-admission';
    const env = createEmptyEnv(seed);
    const jurisdiction = makeJurisdiction(seed, 31337, 'a5', 'b6');
    const signerA = registerTestSigner(env, seed, '1');
    const signerB = registerTestSigner(env, seed, '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [left, right] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const signer = left === entityA ? signerA : signerB;
    const state = makeState(left, signer, jurisdiction, right);
    putDelta(writableAccount(state, right), { ...createDefaultDelta(1), collateral: 4n, ondelta: 4n });
    addReplica(env, state, signer);
    installProofStack(env, state);
    const command = buildCollectiveEntityProposalTx(signer, [{ type: 'settle_propose', data: {
      counterpartyEntityId: right, ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      continuation: { actions: [{ type: 'r2e', receivingEntity: externalWallet, tokenId: 1, amount: 4n }], broadcast: true },
    } }]);
    const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : null;
    try {
      const result = await runAccountAuthorityEntityStage(env, authority ? {
        ownerEntityId: left, ownerSignerId: signer, provider: authority.provider,
        occurrence: { kind: 'runtime-input', inputIndex: 0 },
      } : null, () => applyEntityFrameWithMaterializedTestInfraContext(env, state, [
        signedEntityCommandTx(buildSignedEntityCommand(env, state, signer, [command])),
      ], 2_000));
      expect(result.newState.settlementContinuations?.has(right)).toBe(true);
      expect(selectSettlementContinuation(result.newState)).toEqual({ kind: 'wait', counterpartyId: right });
    } finally { await authority?.close(); }
  });

  test('continuation waits for its matching batch receipt and then selects its exact ready workspace', async () => {
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const state = makeState(LEFT, addr('31'), jurisdiction, RIGHT);
    const account = writableAccount(state, RIGHT);
    const workspace = {
      workspaceHash: '',
      ops: [{ type: 'c2r' as const, tokenId: 1, amount: 4n }],
      lastModifiedByLeft: true,
      status: 'ready_to_submit' as const,
      revision: 1,
      createdAt: 1,
      lastUpdatedAt: 2,
      executorIsLeft: true,
    };
    workspace.workspaceHash = createSettlementWorkspaceHash(account.state, workspace);
    account.state.settlementWorkspace = workspace;
    state.settlementContinuations = new Map([[
      RIGHT,
      {
        workspaceHash: workspace.workspaceHash,
        actions: [{ type: 'r2e', receivingEntity: externalWallet, tokenId: 1, amount: 4n }],
        broadcast: true,
      },
    ]]);

    const executable = {
      kind: 'execute',
      counterpartyId: RIGHT,
      txs: [
        {
          type: 'settle_execute',
          data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true },
        },
        {
          type: 'r2e',
          data: { receivingEntity: externalWallet, tokenId: 1, amount: 4n },
        },
        { type: 'j_broadcast', data: {} },
      ],
    };
    expect(selectSettlementContinuation(state)).toEqual(executable);

    // A recovered batch leaves first and may spend the same reserve.
    state.jBatchState = { ...initJBatch(), recoveryBatches: [createEmptyBatch()] };
    expect(selectSettlementContinuation(state)).toEqual({ kind: 'wait', counterpartyId: RIGHT });

    const unrelatedBatch = createEmptyBatch();
    unrelatedBatch.reserveToReserve.push({ receivingEntity: entity('55'), tokenId: 1, amount: 1n });
    const encodedBatch = encodeJBatch(unrelatedBatch);
    const batchHash = keccak256(encodedBatch);
    state.jBatchState = initJBatch();
    state.jBatchState.sentBatch = {
      batch: unrelatedBatch, encodedBatch, batchHash, entityNonce: 2,
      firstSubmittedAt: 1, lastSubmittedAt: 1, submitAttempts: 1,
    };
    state.jBatchState.status = 'sent';
    expect(selectSettlementContinuation(state)).toEqual({ kind: 'wait', counterpartyId: RIGHT });
    await applyHankoBatchProcessedEvent({
      newState: state, blockNumber: 3,
      event: { type: 'HankoBatchProcessed', data: { entityId: LEFT, batchHash: entity('66'), nonce: 1 } },
    });
    expect(selectSettlementContinuation(state)).toEqual({ kind: 'wait', counterpartyId: RIGHT });
    await applyHankoBatchProcessedEvent({
      newState: state, blockNumber: 4,
      event: { type: 'HankoBatchProcessed', data: { entityId: LEFT, batchHash, nonce: 2 } },
    });
    expect(state.jBatchState.sentBatch).toBeUndefined();
    expect(state.jBatchState.entityNonce).toBe(2);
    expect(selectSettlementContinuation(state)).toEqual(executable);
    expect(state.settlementContinuations.has(RIGHT)).toBe(true);

    state.jBatchState = initJBatch();
    state.jBatchState.batch.reserveToReserve.push({
      receivingEntity: entity('55'),
      tokenId: 1,
      amount: 1n,
    });
    expect(selectSettlementContinuation(state)).toEqual({
      kind: 'wait',
      counterpartyId: RIGHT,
    });

    state.jBatchState = initJBatch();
    account.state.settlementWorkspace = { ...workspace, memo: 'collision' };
    account.state.settlementWorkspace.workspaceHash = createSettlementWorkspaceHash(
      account.state,
      account.state.settlementWorkspace,
    );
    expect(selectSettlementContinuation(state)).toEqual({
      kind: 'discard',
      counterpartyId: RIGHT,
      reason: 'workspace_changed',
    });
  });

  test('settle_transition rejects collateral withdrawal backed only by credit before committing a workspace', async () => {
    for (const byLeft of [true, false]) {
      const account = makeAccount(LEFT, RIGHT);
      const before = account.state;
      const result = await applyAccountTxToMutableReplica(account, {
        type: 'settle_transition',
        data: { kind: 'upsert', revision: 1, executorIsLeft: !byLeft,
          ops: [{ type: 'c2r', tokenId: 1, amount: 1n }] },
      }, byLeft, 1_000);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('Expected invalid collateral withdrawal rejection');
      expect(result.rejection.message).toBe('SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1');
      expect(account.state).toEqual(before);
      expect(account.state.settlementWorkspace).toBeUndefined();
    }
  });

  test('an Account frame creates the workspace and its holds without Entity-local prestate', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });

    const result = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
      memo: 'frame-only proposal',
    });

    expect(result.ok).toBe(true);
    expect(account.state.settlementWorkspace).toMatchObject({
      revision: 1,
      lastModifiedByLeft: true,
      executorIsLeft: false,
      memo: 'frame-only proposal',
      status: 'awaiting_counterparty',
    });
    expect(account.state.settlementWorkspace?.workspaceHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);
  });

  test('invalid user settlement is evicted without halting Account proposal processing', async () => {
    const account = makeAccount(LEFT, RIGHT);
    account.mempool.push({ type: 'settle_transition', data: {
      kind: 'upsert', revision: 1, executorIsLeft: true,
      ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
    } });
    const result = await proposeAccountFrame(
      createAccountConsensusContext(createEmptyEnv('invalid-settlement-eviction')), account, 1_000,
    );
    expect(result).toMatchObject({ ok: true, outcome: 'idle', proposalDroppedTransactions: [{
      index: 0, disposition: 'removed', message: 'SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1',
    }] });
    expect(account.mempool).toHaveLength(0);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect((await upsert(account, { revision: 1, executorIsLeft: true,
      ops: [{ type: 'r2c', tokenId: 1, amount: 1n }],
    })).ok).toBe(true);
  });

  test('peer-signed frame with a credit-only collateral withdrawal is a typed failure, not a Runtime halt', async () => {
    const account = makeAccount(LEFT, RIGHT);
    account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
    const frame = {
      height: 1,
      timestamp: 1_000,
      jHeight: 0,
      accountTxs: [transition({ kind: 'upsert', revision: 1, executorIsLeft: false,
        ops: [{ type: 'c2r', tokenId: 1, amount: 1n }] })],
      prevFrameHash: 'genesis',
      accountStateRoot: computeAccountStateRoot(account.state),
      deltas: [],
      stateHash: '',
      byLeft: false,
    };
    frame.stateHash = computeFrameHash(frame);
    const context = {
      ...createAccountConsensusContext(createEmptyEnv('peer-invalid-settlement-frame')),
      verifyHanko: async (_hanko: string, _hash: string, expectedEntityId: string) =>
        ({ valid: true, entityId: expectedEntityId }),
    };
    const before = safeStringify(account);

    const result = await applyAccountInput(context, account, {
      kind: 'ack_frame',
      fromEntityId: RIGHT,
      toEntityId: LEFT,
      domain: { ...account.state.domain },
      disputeConfig: { ...account.state.disputeConfig },
      watchSeed: account.state.watchSeed,
      proposal: { frame, frameHanko: `0x${'66'.repeat(65)}` },
    });

    expect(result.ok).toBe(false);
    expect('committedFrames' in result).toBe(false);
    expect(accountInputFailureMessage(result)).toContain('SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1');
    expect(safeStringify(account)).toBe(before);
    expect(account.state.settlementWorkspace).toBeUndefined();
  });
}
