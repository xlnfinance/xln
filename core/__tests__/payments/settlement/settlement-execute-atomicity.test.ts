import { expect, test } from 'bun:test';

import { withReadySettlement } from '../../../../rscore/fixtures/entity-resident-group-e/group-e';
import { executeFrame } from '../../../../rscore/fixtures/entity-resident-group-e/runtime-vector';
import { advanceEntityCommandNonce, buildSignedEntityCommand } from '../../../entity/command';
import { signedEntityCommandTx } from '../../../entity/command/command-codec';
import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';
import { applyEntityInput } from '../../../entity/consensus';
import { selectSettlementContinuation } from '../../../entity/consensus/account/settlement-continuation';
import { computeCanonicalEntityConsensusStateHash } from '../../../entity/consensus/state-root';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { getEntityAccountForWrite } from '../../../entity/state/persistent-account-map';
import { handleSettleApprove, handleSettleExecute } from '../../../entity/tx/handlers/payments/settle';
import { applyEntityTx } from '../../../entity/tx/apply';
import { applyDebtCreated } from '../../../entity/tx/j-events-observations/debt';
import type { PendingSettlementContinuation } from '../../../types/entity-tx';
import { makeAccount } from '../../helpers/cross-j';
import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';

test('initially ready settle_execute is idempotent within one and across two signed outer commands', async () => {
  await withReadySettlement(async (sameLeft, sameRight) => {
    await withReadySettlement(async (separateLeft, separateRight) => {
      for (const [separate, left, right] of [
        [false, sameLeft, sameRight],
        [true, separateLeft, separateRight],
      ] as const) {
        const replica = () => [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!;
        const before = replica().state;
        const beforeNonce = before.entityCommandNonces?.bySigner.get(left.signerId)?.nonce ?? 0n;
        const root = computeCanonicalEntityConsensusStateHash(before);
        const account = before.accounts.get(right.entityId)!;
        expect(account.state.settlementWorkspace?.status).toBe('ready_to_submit');
        expect(account.pendingFrame).toBeUndefined();
        expect(account.mempool).toHaveLength(0);
        const tx = {
          type: 'settle_execute' as const,
          data: { counterpartyEntityId: right.entityId, disableC2RShortcut: true },
        };
        const first = buildSignedEntityCommand(left.env, before, left.signerId, [
          buildCollectiveEntityProposalTx(left.signerId, separate ? [tx] : [tx, tx]),
        ]);
        const commands = [signedEntityCommandTx(first)];
        if (separate) {
          const cursor = advanceEntityCommandNonce(before, first);
          commands.push(
            signedEntityCommandTx(
              buildSignedEntityCommand(left.env, cursor, left.signerId, [
                buildCollectiveEntityProposalTx(left.signerId, [tx]),
              ]),
            ),
          );
        }
        const result = await executeFrame(left.env, [
          { entityId: left.entityId, signerId: left.signerId, entityTxs: commands },
        ]);
        expect(result.projection.canonicalEntityInputs).toHaveLength(1);
        expect(result.projection.canonicalEntityInputs[0]!.entityTxs).toHaveLength(separate ? 2 : 1);
        expect(result.outputs).toHaveLength(1);
        expect(replica().state.entityCommandNonces?.bySigner.get(left.signerId)?.nonce).toBe(
          beforeNonce + (separate ? 2n : 1n),
        );
        expect(result.projection.entityFrames).toHaveLength(1);
        expect(result.projection.entityFrames[0]!.txs).toHaveLength(separate ? 2 : 1);
        expect(replica().state.jBatchState?.batch.settlements).toHaveLength(1);
        expect(
          replica()
            .state.accounts.get(right.entityId)
            ?.pendingFrame?.accountTxs.filter(tx => tx.type === 'settle_transition' && tx.data.kind === 'submit'),
        ).toHaveLength(1);
        expect(replica().state.accounts.get(right.entityId)?.mempool).toHaveLength(0);
        const queuedEvents = result.projection.entityFrames[0]!.events.filter(
          event => event.type === 'status' && event.message.startsWith('✅ Settlement submission queued'),
        );
        expect(queuedEvents).toHaveLength(2);
        expect(computeCanonicalEntityConsensusStateHash(replica().state)).not.toBe(root);
      }
    });
  });
});

test('settle_execute skips a counterparty Hanko that no longer verifies, never a halt', async () => {
  // The counterparty can rotate its board after signing; its settlement Hanko
  // then fails the current-board check and settle_execute used to throw a
  // plain Error. The hub scheduler re-emits it every tick: a halt on restart.
  await withReadySettlement(async (left, right) => {
    const committed = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!.state;
    const tx = {
      type: 'settle_execute' as const,
      data: { counterpartyEntityId: right.entityId, disableC2RShortcut: true },
    };
    const live = await handleSettleExecute(createEntityFrameCandidateState(committed), tx, left.env);
    expect(live.newState.jBatchState?.batch.settlements).toHaveLength(1);

    const retired = createEntityFrameCandidateState(committed);
    const account = getEntityAccountForWrite(retired.accounts, right.entityId)!;
    const workspace = account.state.settlementWorkspace!;
    // A genuine Hanko by the same counterparty, over a hash it no longer authorizes.
    account.state = {
      ...account.state,
      settlementWorkspace: { ...workspace, rightHanko: workspace.postSettlementDisputeProof!.rightHanko! },
    };
    const skipped = await handleSettleExecute(createEntityFrameCandidateState(retired), tx, left.env);
    expect(skipped.settlementQueued).toBe(false);
    expect(skipped.newState.jBatchState?.batch.settlements ?? []).toHaveLength(0);
    expect(skipped.accountTxs).toHaveLength(0);
  });
});

// Parity: damaged_signed_evidence_stops_the_runtime (settlement_receipt.rs).
test('settle_execute stops the Runtime over damaged signed evidence', async () => {
  await withReadySettlement(async (left, right) => {
    const committed = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!.state;
    const tx = { type: 'settle_execute' as const, data: { counterpartyEntityId: right.entityId } };
    const wrong = `0x${'ab'.repeat(32)}`;
    const signed = committed.accounts.get(right.entityId)!.state.settlementWorkspace!;
    const proof = signed.postSettlementDisputeProof!;
    for (const damage of [
      { settlementHash: wrong },
      { nonceAtSign: undefined },
      { postSettlementDisputeProof: { ...proof, proofBodyHash: wrong } },
      { postSettlementDisputeProof: { ...proof, disputeHash: wrong } },
      { postSettlementDisputeProof: { ...proof, nonce: proof.nonce + 1 } },
      { postSettlementDisputeProof: { ...proof, leftHanko: '0xzz' } },
      { postSettlementDisputeProof: { ...proof, rightHanko: '0xzz' } },
      { rightHanko: '0xzz' },
      { rightHanko: '' },
      // Hex, but no Hanko envelope.
      { rightHanko: '0x11' },
      { postSettlementDisputeProof: { ...proof, leftHanko: '0x11' } },
      { leftHanko: '0x11' },
    ]) {
      const damaged = createEntityFrameCandidateState(committed);
      const account = getEntityAccountForWrite(damaged.accounts, right.entityId)!;
      account.state = { ...account.state, settlementWorkspace: { ...signed, ...damage } as typeof signed };
      await expect((async () => handleSettleExecute(createEntityFrameCandidateState(damaged), tx, left.env))()).rejects.toMatchObject({
        disposition: 'halt_runtime', code: 'SETTLEMENT_WORKSPACE_CORRUPTION',
      });
    }
  });
});

test.each(['left', 'right'] as const)('stale-hanko settle_execute defers atomically with %s debtor', async debtor => {
  const leftIsDebtor = debtor === 'left';
  await withReadySettlement(async (left, right) => {
    const baseReplica = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!;
    const state = baseReplica.state;
    const account = state.accounts.get(right.entityId)!;
    const workspace = account.state.settlementWorkspace!;
    const savedRightHanko = workspace.rightHanko!;
    const workspaceHash = createSettlementWorkspaceHash(account.state, workspace);
    const sovereignEnv = {
      ...left.env,
      accountAuthorityExecutionMode: undefined,
      accountAuthorityEntityStageProvider: undefined,
    };
    const reservesWithFree = new Map(state.reserves);
    // The token-2 sweep cannot clear a token-1 debt.
    reservesWithFree.set(2, 500n);
    const continuations = new Map([
      [
        right.entityId,
        {
          workspaceHash,
          actions: [{ type: 'r2r' as const, toEntityId: right.entityId, tokenId: 2, amount: 100n }],
          broadcast: false,
        },
      ],
    ]);
    // Retire counterparty settlement Hanko so settle_execute must defer.
    const staleReplica = {
      ...baseReplica,
      state: {
        ...state,
        reserves: reservesWithFree,
        settlementContinuations: continuations,
        accounts: state.accounts.updated(right.entityId, {
          ...account,
          state: {
            ...account.state,
            settlementWorkspace: { ...workspace, rightHanko: workspace.postSettlementDisputeProof!.rightHanko! },
          },
        }),
      },
    };
    applyDebtCreated(staleReplica.state, {
      type: 'DebtCreated',
      blockNumber: 1,
      transactionHash: `0x${'01'.repeat(32)}`,
      data: {
        debtor: leftIsDebtor ? left.entityId : right.entityId,
        creditor: leftIsDebtor ? right.entityId : left.entityId,
        tokenId: 1, amount: '50', debtIndex: 0, debtSeq: '1',
      },
    });

    const chatTx = [{ type: 'chat' as const, data: { from: left.signerId, message: 'wake' } }];
    const deferred = await applyEntityInput(sovereignEnv, staleReplica, {
      entityId: left.entityId,
      signerId: left.signerId,
      entityTxs: chatTx,
    });
    expect(deferred.outcome.kind).toBe('committed');
    expect(deferred.workingReplica.state.jBatchState?.batch.settlements ?? []).toHaveLength(0);
    expect(deferred.workingReplica.state.jBatchState?.batch.reserveToReserve ?? []).toHaveLength(0);
    expect(deferred.workingReplica.state.settlementContinuations?.has(right.entityId)).toBe(true);

    // Restore the valid Hanko and retry the same continuation.
    const restoredAccount = deferred.workingReplica.state.accounts.get(right.entityId)!;
    const restoredReplica = {
      ...deferred.workingReplica,
      state: {
        ...deferred.workingReplica.state,
        accounts: deferred.workingReplica.state.accounts.updated(right.entityId, {
          ...restoredAccount,
          state: {
            ...restoredAccount.state,
            settlementWorkspace: { ...restoredAccount.state.settlementWorkspace!, rightHanko: savedRightHanko },
          },
        }),
      },
    };
    const applied = await applyEntityInput(sovereignEnv, restoredReplica, {
      entityId: left.entityId,
      signerId: left.signerId,
      entityTxs: chatTx,
    });
    expect(applied.outcome.kind).toBe('committed');
    // Depository runs R2R before forgiveness. An indebted sender must still defer both operations.
    if (leftIsDebtor) {
      const after = applied.workingReplica.state;
      expect(after.jBatchState?.batch.settlements ?? []).toHaveLength(0);
      expect(after.jBatchState?.batch.reserveToReserve ?? []).toHaveLength(0);
      expect(after.settlementContinuations?.get(right.entityId)).toEqual(continuations.get(right.entityId));
      return;
    }
    expect(applied.workingReplica.state.jBatchState?.batch.settlements).toHaveLength(1);
    expect(applied.workingReplica.state.jBatchState?.batch.settlements[0]?.forgiveDebts).toEqual([
      { leftIsDebtor: false, tokenId: 1, debtIndex: 0, createdSeq: 1n },
    ]);
    expect(applied.workingReplica.state.jBatchState?.batch.reserveToReserve).toEqual([
      { receivingEntity: right.entityId, tokenId: 2, amount: 100n },
    ]);
    expect(applied.workingReplica.state.settlementContinuations?.has(right.entityId)).toBe(false);
  }, debtor);
});

// Parity: the_stored_workspace_answers_before_the_request_is_read (settlement_receipt.rs).
test('a withdrawal that cannot start, or whose settlement was replaced, is reported to the person', async () => {
  await withReadySettlement(async (left, right) => {
    const baseReplica = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!;
    const env = {
      ...left.env,
      accountAuthorityExecutionMode: undefined,
      accountAuthorityEntityStageProvider: undefined,
    };
    const refused = (reason: string) => ({
      kind: 'runtimeEvent' as const, eventName: 'SettlementRefused',
      data: { entityId: left.entityId, counterpartyId: right.entityId, reason },
    });
    const proposed = await applyEntityTx(env, createEntityFrameCandidateState(baseReplica.state), {
      type: 'settle_propose',
      data: {
        counterpartyEntityId: right.entityId,
        ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
        continuation: { actions: [], broadcast: true },
      },
    });
    expect(proposed.skippedError).toBeUndefined();
    expect(proposed.accountTxs).toHaveLength(0);
    expect(proposed.newState.settlementContinuations?.has(right.entityId) ?? false).toBe(false);
    expect(proposed.candidateEffects).toEqual([refused('workspace_exists')]);

    // Both sides proposed at once and the settlement of the other side was committed.
    const crossed = await applyEntityInput(env, {
      ...baseReplica,
      state: {
        ...baseReplica.state,
        settlementContinuations: new Map([
          [right.entityId, { workspaceHash: `0x${'77'.repeat(32)}`, actions: [], broadcast: true }],
        ]),
      },
    }, {
      entityId: left.entityId,
      signerId: left.signerId,
      entityTxs: [{ type: 'chat' as const, data: { from: left.signerId, message: 'wake' } }],
    });
    expect(crossed.outcome.kind).toBe('committed');
    expect(crossed.workingReplica.state.settlementContinuations?.has(right.entityId) ?? false).toBe(false);
    expect(crossed.candidateEffects).toContainEqual(refused('workspace_changed'));
  });
});

test('a continuation that is over does not take the turn of one that is ready', async () => {
  await withReadySettlement(async (left, right) => {
    const baseReplica = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!;
    const account = baseReplica.state.accounts.get(right.entityId)!;
    const env = { ...left.env, accountAuthorityExecutionMode: undefined, accountAuthorityEntityStageProvider: undefined };
    const over = `0x${'00'.repeat(31)}01`;
    const committed = await applyEntityInput(env, {
      ...baseReplica,
      state: {
        ...baseReplica.state,
        accounts: baseReplica.state.accounts.updated(over, makeAccount(left.entityId, over, account.state.domain)),
        settlementContinuations: new Map([
          [over, { workspaceHash: `0x${'77'.repeat(32)}`, actions: [], broadcast: false }],
          [right.entityId, {
            workspaceHash: createSettlementWorkspaceHash(account.state, account.state.settlementWorkspace!),
            actions: [], broadcast: false,
          }],
        ]),
      },
    }, {
      entityId: left.entityId,
      signerId: left.signerId,
      entityTxs: [{ type: 'chat' as const, data: { from: left.signerId, message: 'wake' } }],
    });
    expect(committed.outcome.kind).toBe('committed');
    // Nothing wakes the board for the second one, so a frame may not leave it ready.
    expect([...committed.workingReplica.state.settlementContinuations?.keys() ?? []]).toEqual([]);
    expect(committed.workingReplica.state.jBatchState?.batch.settlements).toHaveLength(1);
  });
});

test('a continuation whose dependent step cannot run waits whole and leaves the Runtime alive', async () => {
  await withReadySettlement(async (left, right) => {
    const baseReplica = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!;
    const account = baseReplica.state.accounts.get(right.entityId)!;
    const workspaceHash = createSettlementWorkspaceHash(account.state, account.state.settlementWorkspace!);
    const env = {
      ...left.env,
      accountAuthorityExecutionMode: undefined,
      accountAuthorityEntityStageProvider: undefined,
    };
    const stranger = `0x${'ee'.repeat(32)}`;
    for (const action of [
      { type: 'r2r' as const, toEntityId: right.entityId, tokenId: 2, amount: 100n },
      { type: 'r2e' as const, receivingEntity: `0x${'00'.repeat(12)}${'ee'.repeat(20)}`, tokenId: 2, amount: 100n },
      { type: 'r2c' as const, counterpartyId: stranger, tokenId: 1, amount: 1n },
    ]) {
      const continuation = { workspaceHash, actions: [action], broadcast: true };
      const replica = {
        ...baseReplica,
        state: { ...baseReplica.state, settlementContinuations: new Map([[right.entityId, continuation]]) },
      };
      const { outcome, workingReplica } = await applyEntityInput(env, replica, {
        entityId: left.entityId,
        signerId: left.signerId,
        entityTxs: [{ type: 'chat' as const, data: { from: left.signerId, message: 'wake' } }],
      });
      expect(outcome.kind).toBe('committed');
      expect(workingReplica.state.jBatchState?.batch.settlements ?? []).toHaveLength(0);
      expect(workingReplica.state.jBatchState?.sentBatch).toBeUndefined();
      expect(workingReplica.state.settlementContinuations?.get(right.entityId)).toEqual(continuation);
    }
  });
});

// Parity: a_continuation_that_the_chain_refuses_in_part_waits_whole (settlement_receipt.rs).
test('a continuation that the chain would refuse in part waits whole', async () => {
  await withReadySettlement(async (left, right) => {
    const { state } = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!;
    const account = state.accounts.get(right.entityId)!;
    const workspace = account.state.settlementWorkspace!;
    const workspaceHash = createSettlementWorkspaceHash(account.state, workspace);
    const activeDispute = { observedOnChain: true, disputeTimeout: 9_999_999 } as NonNullable<typeof account.activeDispute>;
    const other = `0x${'ee'.repeat(32)}`;
    const select = (
      changed: Partial<typeof account>,
      actions: PendingSettlementContinuation['actions'] = [],
      disputed: string[] = [],
    ) => {
      const accounts = new Map([[right.entityId, { ...account, ...changed }]]);
      for (const peer of disputed) accounts.set(peer, { ...account, activeDispute });
      return selectSettlementContinuation({
        ...state,
        accounts: accounts as never,
        settlementContinuations: new Map([[right.entityId, { workspaceHash, actions, broadcast: true }]]),
      }).kind;
    };
    const deposit = { type: 'r2c' as const, counterpartyId: other, tokenId: 1, amount: 1n };
    const remote = { ...deposit, counterpartyId: left.entityId, receivingEntityId: other };
    expect(select({})).toBe('execute');
    expect(select({ state: { ...account.state, jNonce: workspace.nonceAtSign! } })).toBe('wait');
    expect(select({ activeDispute })).toBe('wait');
    for (const action of [deposit, remote]) {
      expect(select({}, [action], [other])).toBe('wait');
      expect(select({}, [action])).toBe('execute');
    }
    // The dispute of an Account that the intent does not touch holds nothing back.
    expect(select({}, [], [other])).toBe('execute');
  });
});

// Parity: a_second_approval_of_the_same_workspace_defers_nothing (settlement_receipt.rs).
test('a second approval of the same workspace is answered and defers nothing', async () => {
  await withReadySettlement(async (left, right) => {
    const { state } = [...left.env.state.eReplicas.values()].find(row => row.entityId === left.entityId)!;
    const account = state.accounts.get(right.entityId)!;
    const workspaceHash = createSettlementWorkspaceHash(account.state, account.state.settlementWorkspace!);
    const tx = { type: 'settle_approve' as const, data: { counterpartyEntityId: right.entityId, workspaceHash } };
    const { newState } = await handleSettleApprove(createEntityFrameCandidateState(state), tx, left.env);
    expect(newState.deferredAccountProposals?.has(right.entityId) ?? false).toBe(false);
  });
});
