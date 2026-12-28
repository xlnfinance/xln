import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256 } from 'ethers';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { FailureDispositionError } from '../../../../protocol/errors/failure-taxonomy';
import { createSettlementWorkspaceHash } from '../../../../account/tx/handlers/settlement/transition';
import { selectSettlementContinuation } from '../../../../entity/consensus/account/settlement-continuation';
import { proposeAccountFrame } from '../../../../account/consensus/proposal/propose';
import { applyAccountInput } from '../../../../account/consensus';
import { commitAccountFrameTransition } from '../../../../account/consensus/frame/commit-transition';
import { computeAccountStateRoot } from '../../../../account/commitment/state-root';
import { accountAfterOwnProposal } from '../../../../entity/dispute-arguments';
import { signEntityHashes } from '../../../../hanko/signing';
import { generateLazyEntityId } from '../../../../entity/factory';
import {
  buildSettlementHankoDraft,
  handleSettleApprove,
  handleSettlePropose,
  handleSettleUpdate,
} from '../../../../entity/tx/handlers/payments/settle';
import { handleJAbortSentBatch } from '../../../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { createEmptyBatch } from '../../../../jurisdiction/machine/batch';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../../runtime';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { forkAccountReplicaShell } from '../../../../account/state/account-replica-shell';
import type { SettlementOp } from '../../../../types/account';
import { TOKENS } from '../../../../config/constants';
import {
  addReplica,
  addr,
  entity,
  makeAccount,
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
} from '../../../helpers/consensus/settlement-transition';
import { LEFT, RIGHT, putDelta, upsert, upsertOnState } from './fixtures';

export function registerRecovery(test: typeof import('bun:test').test): void {
  test('aborting a stale J batch cannot delete a newer workspace or strand its holds', async () => {
    const env = createEmptyEnv('settlement-transition-stale-j-abort');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const state = makeState(LEFT, addr('35'), jurisdiction, RIGHT);
    const funded = writableAccount(state, RIGHT);
    putDelta(funded, { ...funded.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    expect(
      (
        await upsertOnState(state, RIGHT, {
          revision: 1,
          ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
          executorIsLeft: false,
        })
      ).ok,
    ).toBe(true);
    const account = writableAccount(state, RIGHT);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
    account.state.jNonce = 2;
    state.jBatchState = {
      batch: createEmptyBatch(),
      jurisdiction: null,
      lastBroadcast: 0,
      broadcastCount: 0,
      failedAttempts: 0,
      status: 'sent',
      sentBatch: {
        batch: {
          ...createEmptyBatch(),
          collateralToReserve: [{
            counterparty: RIGHT,
            tokenId: 1,
            amount: 1n,
            nonce: 1,
            sig: '0x1234',
          }],
        },
        batchHash: `0x${'44'.repeat(32)}`,
        encodedBatch: '0x',
        entityNonce: 1,
        firstSubmittedAt: 1_000,
        lastSubmittedAt: 1_000,
        submitAttempts: 1,
      },
      entityNonce: 1,
    };

    const result = await handleJAbortSentBatch(createEntityFrameCandidateState(state), { type: 'j_abort_sent_batch', data: { requeueToCurrent: true, reason: 'stale' } }, env);
    const resultAccount = result.newState.accounts.get(RIGHT)!;

    expect(result.newState.jBatchState?.batch.collateralToReserve).toEqual([]);
    expect(resultAccount.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(resultAccount.state.deltas.get(1)?.leftHold).toBe(4n);
  });

  test('restored Account state continues the same exact workspace hash/revision chain', async () => {
    const live = makeAccount(LEFT, RIGHT);
    const first = await upsert(live, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const restored = forkAccountReplicaShell(live);
    const previousWorkspaceHash = live.state.settlementWorkspace!.workspaceHash;
    const update = transition({
      kind: 'upsert',
      revision: 2,
      previousWorkspaceHash,
      ops: [{ type: 'r2r', tokenId: 1, amount: 2n }],
      executorIsLeft: true,
      memo: 'after restore',
    });

    const [liveResult, restoredResult] = await Promise.all([
      applyAccountTxToMutableReplica(live, update, true, 2_000),
      applyAccountTxToMutableReplica(restored, update, true, 2_000),
    ]);

    expect(liveResult.ok).toBe(true);
    expect(restoredResult.ok).toBe(true);
    expect(restored.state.settlementWorkspace).toEqual(live.state.settlementWorkspace);
    expect(restored.state.deltas.get(1)?.leftHold).toBe(live.state.deltas.get(1)?.leftHold);
  });

  test('Account cloning isolates nested post-settlement proof signatures', async () => {
    const account = makeAccount(LEFT, RIGHT);
    expect((await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      disputeHash: `0x${'61'.repeat(32)}`,
      proofBodyHash: `0x${'62'.repeat(32)}`,
      nonce: 2,
    };

    const clone = forkAccountReplicaShell(account);
    clone.state.settlementWorkspace!.postSettlementDisputeProof!.leftHanko = '0x1234';

    expect(account.state.settlementWorkspace?.postSettlementDisputeProof?.leftHanko).toBeUndefined();
    expect(clone.state.settlementWorkspace?.postSettlementDisputeProof?.leftHanko).toBe('0x1234');
  });
  /**
   * Wiring guard, not a behavioural one: it asserts the two settlement Hanko
   * call sites pass opposite board authority, matching the jurisdiction.
   * Cooperative settlement moves fresh funds and is current-board-only on-chain
   * (Account.sol:894 / Account.sol:790 use verifyCurrentHankoSignature); the
   * post-settlement dispute proof is historical evidence and Account.sol:1063
   * grants it the full previous-board grace. Accepting a rotated-out board on
   * the money path would advance the bilateral state off-chain on a signature
   * the jurisdiction rejects.
   */
  test('settlement Hanko is current-board-only while its dispute proof keeps board grace', () => {
    const repoRoot = process.cwd();
    const accountHankoSource = readFileSync(
      join(repoRoot, 'core/account/tx/handlers/settlement/transition.ts'),
      'utf8',
    );
    const entityHankoSource = readFileSync(
      join(repoRoot, 'core/entity/tx/handlers/payments/settle.ts'),
      'utf8',
    );

    const postProofCall = accountHankoSource.indexOf('assertSigned(postHanko, proof.disputeHash');
    const settlementCall = accountHankoSource.indexOf('assertSigned(settlementHanko, settlementHash');
    expect(postProofCall).toBeGreaterThanOrEqual(0);
    expect(settlementCall).toBeGreaterThan(postProofCall);
    expect(accountHankoSource.slice(postProofCall, settlementCall)).toContain('allowPreviousBoard: true');
    expect(accountHankoSource.slice(settlementCall)).toContain('allowPreviousBoard: false');

    // The Entity helper is shared by both, so the split lives in its argument.
    expect(entityHankoSource).toContain("allowPreviousBoard = authority === 'historicalEvidence'");
    const nonExecutor = entityHankoSource.indexOf("'SETTLEMENT_NONEXECUTOR',");
    const postLeft = entityHankoSource.indexOf("'POST_SETTLEMENT_LEFT',");
    const postRight = entityHankoSource.indexOf("'POST_SETTLEMENT_RIGHT',");
    expect(nonExecutor).toBeGreaterThanOrEqual(0);
    expect(entityHankoSource.slice(nonExecutor, nonExecutor + 80)).toContain("'freshMovement'");
    expect(entityHankoSource.slice(postLeft, postLeft + 80)).toContain("'historicalEvidence'");
    expect(entityHankoSource.slice(postRight, postRight + 80)).toContain("'historicalEvidence'");
  });

  test('stale settle_propose/settle_update reject with FailureDispositionError and continuations skip waiting peers', async () => {
    const state = makeState(LEFT, 100);
    const missingPeer = entity('99');
    const ops: SettlementOp[] = [{ type: 'c2r', tokenId: TOKENS.USDC, amount: 1n }];
    await expect((async () => handleSettlePropose(createEntityFrameCandidateState(state), { type: 'settle_propose', data: { counterpartyEntityId: missingPeer, ops } }, createEmptyEnv('settle-propose-missing') as never, { candidateEffects: [] }))()).rejects.toBeInstanceOf(FailureDispositionError);

    const peerA = entity('22');
    const peerB = entity('33');
    const acctA = makeAccount(LEFT, peerA);
    const acctB = makeAccount(LEFT, peerB);
    const baseA = {
      revision: 1,
      ops,
      lastModifiedByLeft: true,
      executorIsLeft: true,
      status: 'awaiting_counterparty' as const,
      leftHanko: `0x${'11'.repeat(65)}`,
    };
    const hashA = createSettlementWorkspaceHash(acctA.state, baseA);
    acctA.state.settlementWorkspace = { ...baseA, workspaceHash: hashA };
    const baseB = {
      revision: 1,
      ops,
      lastModifiedByLeft: true,
      executorIsLeft: true,
      status: 'ready_to_submit' as const,
      leftHanko: `0x${'22'.repeat(65)}`,
      rightHanko: `0x${'33'.repeat(65)}`,
    };
    const hashB = createSettlementWorkspaceHash(acctB.state, baseB);
    acctB.state.settlementWorkspace = { ...baseB, workspaceHash: hashB };
    const withPeers = makeState(LEFT, 100);
    const accounts = openWritableEntityAccounts(withPeers);
    accounts.set(peerA, acctA);
    accounts.set(peerB, acctB);
    withPeers.settlementContinuations = new Map([
      [peerA, { workspaceHash: hashA, actions: [], broadcast: false }],
      [peerB, { workspaceHash: hashB, actions: [], broadcast: false }],
    ]);

    await expect((async () => handleSettleUpdate(createEntityFrameCandidateState(withPeers), { type: 'settle_update', data: { counterpartyEntityId: peerA, ops } }, createEmptyEnv('settle-update-signed') as never))()).rejects.toBeInstanceOf(FailureDispositionError);

    // Peer A is waiting for right signature, so selector must not HOL-block ready Peer B.
    const selected = selectSettlementContinuation(withPeers);
    expect(selected.kind).toBe('execute');
    if (selected.kind === 'execute') {
      expect(selected.counterpartyId).toBe(peerB);
    }
  });

  test('proposer/commit replays settle_transition hanko without SETTLEMENT_HANKO_NONCE_MISMATCH after proposal proof cursor advance', async () => {
    const env = createEmptyEnv('settlement-proposer-commit-nonce-replay');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signerA = registerTestSigner(env, 'settlement-proposer-commit-nonce-replay', '1');
    const signerB = registerTestSigner(env, 'settlement-proposer-commit-nonce-replay', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    addReplica(env, rightState, rightSigner);
    addReplica(env, leftState, leftSigner);
    installProofStack(env, rightState);
    installProofStack(env, leftState);

    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(leftState, rightEntity, upsertTx, true, 1_000)).ok).toBe(true);

    const rightAccount = writableAccount(rightState, leftEntity);
    const leftAccount = writableAccount(leftState, rightEntity);
    // Match the exact browser worker failure cursors: pre-proposal local=22, peer=21, next=23.
    rightAccount.currentDisputeProofNonce = 22;
    rightAccount.counterpartyDisputeProofNonce = 21;
    rightAccount.proofHeader.nextProofNonce = 23;
    leftAccount.currentDisputeProofNonce = 21;
    leftAccount.counterpartyDisputeProofNonce = 22;
    leftAccount.proofHeader.nextProofNonce = 23;
    rightAccount.currentFrame.accountStateRoot = computeAccountStateRoot(rightAccount.state);
    leftAccount.currentFrame.accountStateRoot = computeAccountStateRoot(leftAccount.state);

    const rightApproval = await handleSettleApprove(createEntityFrameCandidateState(rightState), {
        type: 'settle_approve',
        data: { counterpartyEntityId: leftEntity, workspaceHash: rightAccount.state.settlementWorkspace!.workspaceHash },
      }, env);
    const rightHankoDraft = buildSettlementHankoDraft(
      rightApproval.newState.accounts.get(leftEntity)!,
      rightApproval.newState,
      leftEntity,
      env,
    );
    if (rightHankoDraft.tx?.type !== 'settle_transition' || rightHankoDraft.tx.data.kind !== 'hanko') {
      throw new Error('TEST_PROPOSER_REPLAY_HANKO_MISSING');
    }
    expect(rightHankoDraft.tx.data.settlementNonce).toBe(23);
    const signedTx = await attachSettlementHankoWitness(
      env,
      rightApproval.newState,
      leftEntity,
      rightHankoDraft.tx,
      rightHankoDraft.hashesToSign,
      1,
    );
    const liveRight = forkAccountReplicaShell(rightAccount);
    const liveLeft = forkAccountReplicaShell(leftAccount);
    liveRight.mempool = [signedTx];

    const rightCtx = createAccountConsensusContext(env);
    const proposed = await proposeAccountFrame(rightCtx, liveRight, 2_000);
    expect(proposed.ok).toBe(true);
    if (!proposed.ok || proposed.outcome !== 'proposed') throw new Error('TEST_PROPOSER_REPLAY_PROPOSAL_FAILED');
    // finalizeAccountProposal bumped these onto liveRight while pendingFrame is in flight.
    expect(liveRight.currentDisputeProofNonce).toBe(23);
    expect(liveRight.proofHeader.nextProofNonce).toBe(24);
    expect(liveRight.pendingAccountInput?.proposal?.disputeHanko?.proofNonce).toBe(23);

    // A dispute rebuilds the state of the unanswered proposal, also after a refusal signed above it.
    const refused = forkAccountReplicaShell(liveRight);
    refused.currentDisputeProofNonce = 24;
    refused.proofHeader.nextProofNonce = 25;
    for (const frozen of [liveRight, refused]) {
      const rebuilt = await accountAfterOwnProposal(frozen, rightCtx);
      expect(rebuilt?.state.settlementWorkspace?.nonceAtSign).toBe(23);
      expect(computeAccountStateRoot(rebuilt!.state)).toBe(liveRight.pendingFrame!.accountStateRoot);
    }
    expect(liveRight.proofHeader.nextProofNonce).toBe(24);

    // Negative check: receiver/collision-commit (without proposer/commit cursor rewind) still rejects 23 vs 24.
    await expect(commitAccountFrameTransition({
      context: rightCtx,
      account: forkAccountReplicaShell(liveRight),
      frame: liveRight.pendingFrame!,
      proposerIsLeft: false,
      role: 'receiver/collision-commit',
    })).rejects.toThrow('SETTLEMENT_HANKO_NONCE_MISMATCH:23:24');

    const [frameSig, disputeSig] = await signEntityHashes(
      env,
      rightEntity,
      rightSigner,
      proposed.hashesToSign.map(({ hash }) => hash),
    );
    const wireProposal = structuredClone(proposed.accountInput);
    if (!wireProposal.proposal) throw new Error('TEST_PROPOSER_REPLAY_MISSING_WIRE_PROPOSAL');
    wireProposal.proposal.frameHanko = frameSig;
    if (wireProposal.proposal.disputeHanko && disputeSig) {
      wireProposal.proposal.disputeHanko.hanko = disputeSig;
    }

    const leftCtx = createAccountConsensusContext(env);
    const ackBuild = await applyAccountInput(leftCtx, liveLeft, wireProposal);
    expect(ackBuild.ok).toBe(true);
    if (!ackBuild.ok || !ackBuild.response || !ackBuild.hashesToSign) {
      throw new Error('TEST_PROPOSER_REPLAY_LEFT_ACK_BUILD_FAILED');
    }
    const [leftFrameSig, leftDisputeSig] = await signEntityHashes(
      env,
      leftEntity,
      leftSigner,
      ackBuild.hashesToSign.map(({ hash }) => hash),
    );
    const wireAck = structuredClone(ackBuild.response);
    if (wireAck.ack) {
      wireAck.ack.frameHanko = leftFrameSig;
      if (wireAck.ack.disputeHanko && leftDisputeSig) {
        wireAck.ack.disputeHanko.hanko = leftDisputeSig;
      }
    }

    // Proposer commits via commitAccountFrameTransition re-execution (settle_transition is never cached).
    const committed = await applyAccountInput(rightCtx, liveRight, wireAck);
    expect(committed.ok).toBe(true);
    expect(liveRight.pendingFrame).toBeUndefined();
    expect(liveRight.currentDisputeProofNonce).toBe(23);
    expect(liveRight.proofHeader.nextProofNonce).toBeGreaterThanOrEqual(24);
    expect(liveRight.state.settlementWorkspace?.nonceAtSign).toBe(23);
  });

  test('proposer/commit does not rewind a reused dispute proof N when settle_transition uses N+1', async () => {
    const env = createEmptyEnv('settlement-proposer-commit-reused-proof-nonce');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signerA = registerTestSigner(env, 'settlement-proposer-commit-reused-proof-nonce', '1');
    const signerB = registerTestSigner(env, 'settlement-proposer-commit-reused-proof-nonce', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, rightState);

    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, true, 1_000)).ok).toBe(true);

    const rightAccount = forkAccountReplicaShell(rightState.accounts.get(leftEntity)!);
    const clauseEvaluator = env.state.jReplicas.get(jurisdiction.name)!.contracts.clauseEvaluator;
    const body = buildAccountProofBody(rightAccount, clauseEvaluator);
    rightAccount.currentDisputeProofNonce = 25;
    rightAccount.counterpartyDisputeProofNonce = 24;
    rightAccount.currentDisputeProofBodyHash = body.proofBodyHash;
    rightAccount.currentDisputeProofProposerIsLeft = false;
    rightAccount.currentDisputeHash = keccak256('0x1234');
    rightAccount.currentDisputeProofHanko = `0x${'77'.repeat(65)}`;
    rightAccount.proofHeader.nextProofNonce = 26;
    rightAccount.currentFrame.accountStateRoot = computeAccountStateRoot(rightAccount.state);

    // Sync nextProofNonce in state view for buildSettlementHankoDraft (settlementNonce = 26, postProof = 27).
    const stateAcct = openWritableEntityAccounts(rightState).getForWrite(leftEntity)!;
    stateAcct.currentDisputeProofNonce = 25;
    stateAcct.counterpartyDisputeProofNonce = 24;
    stateAcct.proofHeader.nextProofNonce = 26;

    const rightApproval = await handleSettleApprove(createEntityFrameCandidateState(rightState), {
        type: 'settle_approve',
        data: { counterpartyEntityId: leftEntity, workspaceHash: stateAcct.state.settlementWorkspace!.workspaceHash },
      }, env);
    const rightHankoDraft = buildSettlementHankoDraft(
      rightApproval.newState.accounts.get(leftEntity)!,
      rightApproval.newState,
      leftEntity,
      env,
    );
    if (rightHankoDraft.tx?.type !== 'settle_transition' || rightHankoDraft.tx.data.kind !== 'hanko') {
      throw new Error('TEST_REUSED_PROOF_HANKO_MISSING');
    }
    expect(rightHankoDraft.tx.data.settlementNonce).toBe(26);
    const signedTx = await attachSettlementHankoWitness(
      env,
      rightApproval.newState,
      leftEntity,
      rightHankoDraft.tx,
      rightHankoDraft.hashesToSign,
      1,
    );
    rightAccount.mempool = [signedTx];

    const rightCtx = createAccountConsensusContext(env);
    const proposed = await proposeAccountFrame(rightCtx, rightAccount, 2_000);
    expect(proposed.ok).toBe(true);
    if (!proposed.ok || proposed.outcome !== 'proposed') throw new Error('TEST_REUSED_PROOF_PROPOSAL_FAILED');
    // Unchanged proofBodyHash reuses proof nonce 25 while nextProofNonce remains 26.
    expect(rightAccount.pendingAccountInput?.proposal?.disputeHanko?.proofNonce).toBe(25);
    expect(rightAccount.currentDisputeProofNonce).toBe(25);
    expect(rightAccount.proofHeader.nextProofNonce).toBe(26);

    const committed = await commitAccountFrameTransition({
      context: rightCtx,
      account: rightAccount,
      frame: rightAccount.pendingFrame!,
      proposerIsLeft: false,
      role: 'proposer/commit',
    });
    expect(committed.accountStateRoot).toBe(rightAccount.pendingFrame!.accountStateRoot);
    expect(rightAccount.state.settlementWorkspace?.nonceAtSign).toBe(26);
    expect(rightAccount.currentDisputeProofNonce).toBe(25);
    expect(rightAccount.proofHeader.nextProofNonce).toBe(26);
  });

  test('fails closed on corrupted persisted workspaceHash while rejecting stale command hashes', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const created = await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect(created.ok).toBe(true);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    // Peer/command stale hash -> typed validation rejection, does not throw.
    const staleClear = await applyAccountTxToMutableReplica(
      account,
      transition({
        kind: 'clear',
        revision: 1,
        workspaceHash: '0x' + '11'.repeat(32),
      }),
      true,
      2_000,
    );
    expect(staleClear.ok).toBe(false);
    if (!staleClear.ok) {
      expect(staleClear.rejection.message).toContain('SETTLEMENT_WORKSPACE_TARGET_HASH_MISMATCH');
    }
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);

    // Corrupted persisted workspaceHash -> must fail loudly, never swallow as tx validation reject.
    account.state.settlementWorkspace = {
      ...account.state.settlementWorkspace!,
      workspaceHash: '0x' + '00'.repeat(32),
    };
    await expect(
      applyAccountTxToMutableReplica(
        account,
        transition({
          kind: 'clear',
          revision: 1,
          workspaceHash: '0x' + '00'.repeat(32),
        }),
        true,
        3_000,
      ),
    ).rejects.toThrow('SETTLEMENT_WORKSPACE_HASH_CORRUPTION');
  });
}
