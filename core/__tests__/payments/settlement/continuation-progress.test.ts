import { expect, test } from 'bun:test';
import { applyEntityInput } from '../../../entity/consensus';
import { selectSettlementContinuation } from '../../../entity/consensus/account/settlement-continuation';
import { hasProposableAccount, hasQueuedOrPendingAccountWork } from '../../../entity/consensus/account/work-index';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { generateLazyEntityId } from '../../../entity/factory';
import { commitEntityFrameCandidateState, createEntityFrameCandidateState } from '../../../entity/state-clone';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { compareStableText } from '../../../protocol/serialization';
import { createEmptyEnv } from '../../../runtime';
import { createDueScheduledWakeInputs } from '../../../runtime/mempool/scheduled-wake';
import type { PendingSettlementContinuation } from '../../../types/entity-tx';
import {
  applyEntityAccountTx,
  commitHankoStep,
  installProofStack,
  transition,
  writableAccount,
} from '../../helpers/consensus/settlement-transition';
import { makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts, registerTestSigner } from '../../helpers/cross-j';

const signedContinuations = async (withStaleApproval = false) => {
  const seed = 'settlement-independent-withdrawals';
  const env = createEmptyEnv(seed);
  env.state.timestamp = 5_000;
  const jurisdiction = makeJurisdiction(seed, 31337, 'a1', 'b2');
  const signers = ['1', '2', '3'].map(slot => {
    const signerId = registerTestSigner(env, seed, slot);
    return { signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
  }).sort((a, b) => compareStableText(a.entityId, b.entityId));
  const owner = signers[0]!;
  const blocked = signers[1]!.entityId;
  const ready = signers[2]!.entityId;
  const state = makeState(owner.entityId, owner.signerId, jurisdiction);
  state.reserves.set(1, 8n);
  installProofStack(env, state);
  const intents = new Map<string, PendingSettlementContinuation>();
  const approve = async (local: EntityState, remote: EntityState, amount: bigint) => {
    const request = transition({
      kind: 'upsert', revision: 1, executorIsLeft: true,
      ops: [{ type: 'r2r', tokenId: 1, amount }],
    });
    expect((await applyEntityAccountTx(local, remote.entityId, request, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(remote, local.entityId, request, true, 1_000)).ok).toBe(true);
    await commitHankoStep(env, remote, local, 2_000);
    // The fixture commits the executor's approval directly instead of running its deferred job.
    local.deferredAccountProposals?.delete(remote.entityId);
    return (await commitHankoStep(env, local, remote, 3_000)).data;
  };
  // Install the two Accounts in reverse order. The executor visits the lower id first.
  for (const { entityId, signerId } of signers.slice(1).reverse()) {
    const peer = makeState(entityId, signerId, jurisdiction, owner.entityId);
    installProofStack(env, peer);
    openWritableEntityAccounts(state).set(entityId, makeAccount(owner.entityId, entityId, {
      chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress!,
    }));
    const stale = entityId === ready && withStaleApproval
      ? await approve(createEntityFrameCandidateState(state), createEntityFrameCandidateState(peer), 3n)
      : undefined;
    await approve(state, peer, 4n);
    await commitHankoStep(env, peer, state, 4_000);
    const workspace = state.accounts.get(entityId)!.state.settlementWorkspace!;
    expect(workspace.status).toBe('ready_to_submit');
    if (stale) {
      expect(stale.workspaceHash).not.toBe(workspace.workspaceHash);
      writableAccount(state, entityId).mempool.push({ type: 'settle_transition', data: stale });
    }
    intents.set(entityId, {
      workspaceHash: workspace.workspaceHash,
      actions: entityId === blocked ? [{ type: 'r2r', toEntityId: entityId, tokenId: 2, amount: 100n }] : [],
      broadcast: false,
    });
  }
  state.settlementContinuations = PersistentEntityCollectionMap.from(intents);
  commitEntityFrameCandidateState(state);
  const replica = env.state.eReplicas.get(`${owner.entityId}:${owner.signerId}`)!;
  return { env, state, owner, blocked, ready, intents, replica, signers };
};

test.each([false, true])('a blocked withdrawal keeps its intent and another settles (obsolete approval %s)', async stale => {
  const { env, state, owner, blocked, ready, intents, replica } = await signedContinuations(stale);
  const { outcome, workingReplica } = await applyEntityInput(env, replica, {
    ...owner, entityTxs: [{ type: 'chat', data: { from: owner.signerId, message: 'wake' } }],
  });
  expect(outcome.kind).toBe('committed');
  const after = workingReplica.state;
  expect(after.accounts.get(ready)?.mempool.some(tx =>
    tx.type === 'settle_transition' && tx.data.kind === 'hanko')).toBe(false);
  expect(state.accounts.get(ready)?.mempool.some(tx =>
    tx.type === 'settle_transition' && tx.data.kind === 'hanko')).toBe(stale);
  expect(after.settlementContinuations?.get(blocked)).toEqual(intents.get(blocked));
  expect(after.accounts.get(blocked)?.pendingFrame).toBeUndefined();
  expect(after.jBatchState?.batch.settlements?.map(row => row.rightEntity) ?? []).toEqual([ready]);
  expect(after.settlementContinuations?.has(ready)).toBe(false);
  expect(state.settlementContinuations?.size).toBe(2);
});

test('a ready signed settlement gets one leader change after a later frame', async () => {
  const { state, ready, intents, replica, signers } = await signedContinuations();
  // Project the signed Account onto a follower for the scheduler only. The transaction
  // itself executes in the companion test with the original board.
  const validators = signers.map(seat => seat.signerId);
  const follower: EntityReplica = {
    ...replica,
    signerId: validators[2]!,
    isProposer: false,
    state: {
      ...state, height: 2, prevFrameHash: ready,
      config: { ...state.config, validators, threshold: 2n, shares: Object.fromEntries(validators.map(id => [id, 1n])) },
      settlementContinuations: PersistentEntityCollectionMap.from(new Map([[ready, intents.get(ready)!]])),
    },
  };
  const votes = (view: number, changedAtHeight: number) => {
    const env = createEmptyEnv('second-leader-timeout');
    env.state.timestamp = 10_000_000;
    follower.state.leaderState = { activeValidatorId: validators[view]!, view, changedAtHeight };
    env.state.eReplicas.set(`${follower.entityId}:${follower.signerId}`, follower);
    expect(hasQueuedOrPendingAccountWork(follower.state)).toBe(false);
    expect(hasProposableAccount(env, follower.state)).toBe(false);
    expect(selectSettlementContinuation(follower.state)).toMatchObject({ kind: 'execute', counterpartyId: ready });
    return createDueScheduledWakeInputs(env, env.state.timestamp).filter(input => input.leaderTimeoutVote).length;
  };
  expect(votes(0, 0)).toBe(1);
  expect(votes(1, 2)).toBe(0); // The leader changed at this very height.
  expect(votes(1, 1)).toBe(1); // Another frame has committed since the change.
});
