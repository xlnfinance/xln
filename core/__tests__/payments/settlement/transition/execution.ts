import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect } from 'bun:test';
import { FailureDispositionError } from '../../../../protocol/errors/failure-taxonomy';
import { applyEntityTx } from '../../../../entity/tx/apply';
import type { EntityTx } from '../../../../types/entity-tx';
import { computeCanonicalEntityConsensusStateHash } from '../../../../entity/consensus/state-root';
import { signEntityHashes } from '../../../../hanko/signing';
import { generateLazyEntityId, generateNumberedEntityId } from '../../../../entity/factory';
import {
  buildSettlementHankoDraft,
  handleSettleExecute,
  processCommittedSettlementTransitionFollowup,
} from '../../../../entity/tx/handlers/payments/settle';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../../jurisdiction/machine/board-registry';
import { createEmptyEnv } from '../../../../runtime';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { forkAccountReplicaShell } from '../../../../account/state/account-replica-shell';
import type { EntityState } from '../../../../entity/types';
import {
  addReplica,
  addr,
  entity,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  registerTestSigner,
} from '../../../helpers/cross-j';
import {
  transition,
  writableAccount,
  applyEntityAccountTx,
  installProofStack,
  attachSettlementHankoWitness,
  commitHankoStep,
} from '../../../helpers/consensus/settlement-transition';
import {
  LEFT,
  RIGHT,
  sealWritableAccounts,
  upsertOnState,
  signedWorkspaceAccount,
  installRegisteredBoard,
} from './fixtures';

export function registerExecution(test: typeof import('bun:test').test): void {
  test('duplicate execute is a typed rejection that preserves signed settlement and queued work', async () => {
    const env = createEmptyEnv('settlement-duplicate-execute');
    const jurisdiction = makeJurisdiction('settlement-duplicate-execute', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'settlement-duplicate-execute', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    const account = await signedWorkspaceAccount(7);
    account.mempool.push(transition({
      kind: 'submit', revision: 1,
      workspaceHash: account.state.settlementWorkspace!.workspaceHash,
    }));
    openWritableEntityAccounts(state).set(RIGHT, account);
    sealWritableAccounts(state);
    const beforeRoot = computeCanonicalEntityConsensusStateHash(state);
    const beforeAccount = forkAccountReplicaShell(account);

    const execution = (async () => handleSettleExecute(createEntityFrameCandidateState(state), {
      type: 'settle_execute', data: { counterpartyEntityId: RIGHT },
    }, env))();
    await expect(execution).rejects.toBeInstanceOf(FailureDispositionError);
    await expect(execution).rejects.toMatchObject({
      disposition: 'reject', code: 'SETTLEMENT_TRANSITION_ALREADY_PENDING',
    });
    expect(computeCanonicalEntityConsensusStateHash(state)).toBe(beforeRoot);
    expect(state.accounts.get(RIGHT)).toEqual(beforeAccount);
    expect(state.jBatchState).toBeUndefined();
  });

  test('executor re-queues a cleared signed settlement identically when matching submit sits in pendingFrame vs mempool', async () => {
    const runWithSubmitIn = async (placement: 'mempool' | 'pendingFrame', markAlreadySettled: boolean) => {
      const env = createEmptyEnv(`settlement-requeue-${placement}-${markAlreadySettled}`);
      const jurisdiction = makeJurisdiction(`settlement-requeue-${placement}`, 31337, 'a1', 'b2');
      const signerA = registerTestSigner(env, `settlement-requeue-${placement}-${markAlreadySettled}`, '1');
      const signerB = registerTestSigner(env, `settlement-requeue-${placement}-${markAlreadySettled}`, '2');
      const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
      const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
      const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
      const leftSigner = leftEntity === entityA ? signerA : signerB;
      const rightSigner = rightEntity === entityA ? signerA : signerB;
      const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
      const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
      addReplica(env, leftState, leftSigner);
      addReplica(env, rightState, rightSigner);
      installProofStack(env, rightState);
      const upsertTx = transition({
        kind: 'upsert',
        revision: 1,
        ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
        executorIsLeft: true,
      });
      expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, true, 1_000)).ok).toBe(true);
      expect((await applyEntityAccountTx(leftState, rightEntity, upsertTx, true, 1_000)).ok).toBe(true);
      await commitHankoStep(env, rightState, leftState, 2_000);
      await commitHankoStep(env, leftState, rightState, 3_000);
      await commitHankoStep(env, rightState, leftState, 4_000);

      const account = writableAccount(leftState, rightEntity);
      expect(account.state.settlementWorkspace!.status).toBe('ready_to_submit');
      if (markAlreadySettled) {
        account.shadow.observedSettledNonce = account.state.settlementWorkspace!.nonceAtSign;
      }
      const submitTx = transition({
        kind: 'submit',
        revision: 1,
        workspaceHash: account.state.settlementWorkspace!.workspaceHash,
      });
      if (placement === 'mempool') {
        account.mempool.push(submitTx);
      } else {
        account.pendingFrame = {
          height: account.currentHeight + 1,
          timestamp: leftState.timestamp,
          jHeight: 0,
          accountTxs: [submitTx],
          prevFrameHash: account.currentFrame.stateHash,
          accountStateRoot: account.currentFrame.accountStateRoot,
          stateHash: `0x${'ab'.repeat(32)}`,
        };
      }
      sealWritableAccounts(leftState);
      const res = await handleSettleExecute(createEntityFrameCandidateState(leftState), {
        type: 'settle_execute',
        data: { counterpartyEntityId: rightEntity },
      }, env);
      return {
        settlementQueued: res.settlementQueued,
        accountTxs: res.accountTxs,
        draftOps: res.newState.jBatchState?.batch.settlements.length ?? 0,
        messages: res.newState.messages?.slice(-1) ?? [],
      };
    };

    const inMempool = await runWithSubmitIn('mempool', false);
    const inPendingFrame = await runWithSubmitIn('pendingFrame', false);
    expect(inMempool).toMatchObject({ settlementQueued: true, accountTxs: [], draftOps: 1 });
    expect(inPendingFrame).toEqual(inMempool);

    const settledInMempool = await runWithSubmitIn('mempool', true);
    const settledInPendingFrame = await runWithSubmitIn('pendingFrame', true);
    expect(settledInMempool).toMatchObject({ settlementQueued: false, accountTxs: [], draftOps: 0 });
    expect(settledInPendingFrame).toEqual(settledInMempool);
  });

  test('stale approvals, wrong executors and signed cancellations refuse only the request', async () => {
    const env = createEmptyEnv('settlement-transition-non-executor');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-non-executor', '1');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    addReplica(env, leftState, leftSigner);
    expect((await upsertOnState(leftState, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    const account = writableAccount(leftState, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'91'.repeat(32)}`;

    for (const [tx, reason] of [
      [{ type: 'settle_execute', data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true } }, 'SETTLEMENT_EXECUTOR_MISMATCH'],
      [{ type: 'settle_approve', data: { counterpartyEntityId: RIGHT, workspaceHash: entity('98') } }, 'SETTLEMENT_APPROVAL_WORKSPACE_HASH_MISMATCH'],
      [{ type: 'settle_reject', data: { counterpartyEntityId: RIGHT } }, 'SETTLEMENT_REJECT_SIGNED_FORBIDDEN'],
    ] satisfies [EntityTx, string][]) {
      const rejected = await applyEntityTx(env, leftState, tx);
      expect(rejected.skippedError).toContain(reason);
      expect(rejected.newState).toBe(leftState);
      expect(rejected.candidateEffects).toEqual([]);
      expect(rejected.storageChanges).toEqual([]);
    }

    expect(leftState.jBatchState).toBeUndefined();
    expect(account.mempool).toHaveLength(0);
  });

  test('elected executor rejects a signed workspace missing its exact nonce before J batch mutation', async () => {
    const env = createEmptyEnv('settlement-transition-missing-signed-nonce');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-missing-signed-nonce', '1');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    addReplica(env, leftState, leftSigner);
    expect((await upsertOnState(leftState, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(leftState, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    account.state.settlementWorkspace!.settlementHash = `0x${'92'.repeat(32)}`;

    await expect((async () => handleSettleExecute(createEntityFrameCandidateState(leftState), {
      type: 'settle_execute',
      data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true },
    }, env))()).rejects.toThrow('SETTLEMENT_SIGNED_NONCE_MISSING');

    expect(leftState.jBatchState).toBeUndefined();
    expect(account.mempool).toHaveLength(0);
  });

  test('elected executor rejects a signed workspace missing its exact hash before J batch mutation', async () => {
    const env = createEmptyEnv('settlement-transition-missing-signed-hash');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-missing-signed-hash', '1');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    addReplica(env, leftState, leftSigner);
    expect((await upsertOnState(leftState, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(leftState, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;

    await expect((async () => handleSettleExecute(createEntityFrameCandidateState(leftState), {
      type: 'settle_execute',
      data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true },
    }, env))()).rejects.toThrow('SETTLEMENT_SIGNED_HASH_MISSING');

    expect(leftState.jBatchState).toBeUndefined();
    expect(account.mempool).toHaveLength(0);
  });

  test('the executor receives the settlement Hanko only after its own new proof is pinned', async () => {
    const rightEnv = createEmptyEnv('settlement-transition-post-proof-wire');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signerA = registerTestSigner(rightEnv, 'settlement-transition-post-proof-wire', '1');
    const signerB = registerTestSigner(rightEnv, 'settlement-transition-post-proof-wire', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    addReplica(rightEnv, rightState, rightSigner);
    addReplica(rightEnv, leftState, leftSigner);
    installProofStack(rightEnv, rightState);
    const tx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(rightState, leftEntity, tx, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(leftState, rightEntity, tx, true, 1_000)).ok).toBe(true);
    const workspaceOf = (state: EntityState, peer: string) => state.accounts.get(peer)!.state.settlementWorkspace!;
    const workspaceHash = workspaceOf(leftState, rightEntity).workspaceHash;

    const approval = await commitHankoStep(rightEnv, rightState, leftState, 2_000);
    expect(approval.signs).toEqual(['dispute']);
    expect(approval.data).toMatchObject({ settlementNonce: 1, postProof: { nonce: 2 } });
    expect(approval.data.postProof.hanko).toBeDefined();
    // An executor that falls silent here holds nothing it can broadcast.
    expect(approval.data.settlementHash).toBeUndefined();
    expect(workspaceOf(leftState, rightEntity)).toMatchObject({ status: 'awaiting_counterparty' });
    expect(workspaceOf(leftState, rightEntity).rightHanko).toBeUndefined();
    const { settlementHash } = workspaceOf(leftState, rightEntity);
    const [settlementHanko] = await signEntityHashes(rightEnv, rightEntity, rightSigner, [settlementHash!]);
    const early = transition({ ...approval.data, settlementHash, settlementHanko });
    for (const [state, peer] of [[leftState, rightEntity], [rightState, leftEntity]] as const) {
      const context = createAccountConsensusContext(rightEnv);
      expect(await applyEntityAccountTx(state, peer, early, false, 2_001, context)).toMatchObject({
        ok: false,
        rejection: { message: expect.stringContaining('SETTLEMENT_RELEASE_BEFORE_EXECUTOR_PROOF') },
      });
    }

    expect(leftState.deferredAccountProposals?.get(rightEntity)).toBe(workspaceHash);
    expect(rightState.deferredAccountProposals?.has(leftEntity) ?? false).toBe(false);
    const executor = await commitHankoStep(rightEnv, leftState, rightState, 3_000);
    expect(executor.signs).toEqual(['dispute']);
    expect(executor.data.settlementHash).toBeUndefined();
    expect(workspaceOf(rightState, leftEntity).status).toBe('awaiting_counterparty');

    expect(rightState.deferredAccountProposals?.get(leftEntity)).toBe(workspaceHash);
    const release = await commitHankoStep(rightEnv, rightState, leftState, 4_000);
    expect(release.signs).toEqual(['settlement']);
    expect(release.data.settlementHanko).toBeDefined();
    expect(release.data.postProof.hanko).toBe(approval.data.postProof.hanko);

    const finalized = workspaceOf(leftState, rightEntity);
    expect(finalized.status).toBe('ready_to_submit');
    expect(finalized.leftHanko).toBeUndefined();
    expect(finalized.rightHanko).toBeDefined();
    expect(finalized.postSettlementDisputeProof?.leftHanko).toBeDefined();
    expect(finalized.postSettlementDisputeProof?.rightHanko).toBeDefined();
    expect(workspaceOf(rightState, leftEntity)).toEqual(finalized);
  });

  test('a registered local proposer verifies its Hanko against certified board authority', async () => {
    const env = createEmptyEnv('settlement-transition-registered-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-registered', 31337, 'a3', 'b4');
    const leftSigner = registerTestSigner(env, 'settlement-transition-registered-hanko', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-registered-hanko', '2');
    const leftEntity = generateNumberedEntityId(2).toLowerCase();
    const rightEntity = generateLazyEntityId([rightSigner], 1n).toLowerCase();
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, leftState);
    const registeredBoardHash = generateLazyEntityId([leftSigner], 1n).toLowerCase();
    installRegisteredBoard(
      env,
      leftState,
      jurisdiction,
      registeredBoardHash,
    );
    installRegisteredBoard(
      env,
      rightState,
      jurisdiction,
      registeredBoardHash,
      leftEntity,
    );
    expect(resolveObserverCertifiedBoardHash(
      rightState,
      getCertifiedBoardNodeStore(env),
      leftEntity,
    )).toBe(registeredBoardHash);

    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect((await applyEntityAccountTx(leftState, rightEntity, upsertTx, false, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, false, 1_000)).ok).toBe(true);

    await commitHankoStep(env, rightState, leftState, 1_500);
    const hankoDraft = buildSettlementHankoDraft(leftState.accounts.get(rightEntity)!, leftState, rightEntity, env);
    expect(hankoDraft.hashesToSign.map(({ type }) => type)).toEqual(['settlement', 'dispute']);
    const draft = hankoDraft.tx;
    if (draft?.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_REGISTERED_SETTLEMENT_HANKO_MISSING');
    }
    const hankoState = leftState;
    const hankoTx = await attachSettlementHankoWitness(
      env,
      hankoState,
      rightEntity,
      draft,
      hankoDraft.hashesToSign,
      1,
    );
    const result = await applyEntityAccountTx(
      hankoState,
      rightEntity,
      hankoTx,
      true,
      2_000,
      createAccountConsensusContext(env, hankoState),
    );
    expect(result).toMatchObject({ ok: true });
    expect(hankoState.accounts.get(rightEntity)!.state.settlementWorkspace?.leftHanko).toBeDefined();
    const receiverResult = await applyEntityAccountTx(
      rightState,
      leftEntity,
      hankoTx,
      true,
      2_000,
      createAccountConsensusContext(env, rightState),
      registeredBoardHash,
    );
    expect(receiverResult).toMatchObject({ ok: true });
  });

  test('only the final settlement transition in a committed Account frame can trigger approval', async () => {
    const env = createEmptyEnv('settlement-transition-final-frame-state');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-final-frame-state', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-final-frame-state', '2');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    const rightSecondSigner = addr('34');
    rightState.config.validators = [rightSigner, rightSecondSigner];
    rightState.config.shares = { [rightSigner]: 1n, [rightSecondSigner]: 1n };
    rightState.config.threshold = 2n;
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    const first = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect((await applyEntityAccountTx(rightState, LEFT, first, true, 1_000)).ok).toBe(true);
    const account = writableAccount(rightState, LEFT);
    const second = transition({
      kind: 'upsert',
      revision: 2,
      previousWorkspaceHash: account.state.settlementWorkspace!.workspaceHash,
      ops: [{ type: 'r2r', tokenId: 1, amount: 2n }],
      executorIsLeft: false,
    });
    expect((await applyEntityAccountTx(rightState, LEFT, second, true, 1_001)).ok).toBe(true);
    const afterSecond = writableAccount(rightState, LEFT);
    const frame = {
      ...afterSecond.currentFrame,
      height: 1,
      timestamp: 1_001,
      accountTxs: [first, second],
    };

    processCommittedSettlementTransitionFollowup(
      afterSecond,
      first,
      frame,
      true,
      LEFT,
      rightState,
      env,
    );
    processCommittedSettlementTransitionFollowup(
      afterSecond,
      second,
      frame,
      true,
      LEFT,
      rightState,
      env,
    );

    expect(rightState.deferredAccountProposals?.get(LEFT))
      .toBe(afterSecond.state.settlementWorkspace?.workspaceHash);
  });
}
