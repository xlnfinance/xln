import { expect, test } from 'bun:test';
import { applyEntityInput } from '../../../entity/consensus';
import { generateLazyEntityId } from '../../../entity/factory';
import { commitEntityFrameCandidateState } from '../../../entity/state-clone';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { compareStableText } from '../../../protocol/serialization';
import { createEmptyEnv } from '../../../runtime';
import type { PendingSettlementContinuation } from '../../../types/entity-tx';
import {
  applyEntityAccountTx,
  commitHankoStep,
  installProofStack,
  transition,
} from '../../helpers/consensus/settlement-transition';
import { makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts, registerTestSigner } from '../../helpers/cross-j';

test('a blocked withdrawal keeps its intent without stopping an independent signed settlement', async () => {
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
  // Install the two Accounts in reverse order. The executor visits the lower id first.
  for (const { entityId, signerId } of signers.slice(1).reverse()) {
    const peer = makeState(entityId, signerId, jurisdiction, owner.entityId);
    installProofStack(env, peer);
    openWritableEntityAccounts(state).set(entityId, makeAccount(owner.entityId, entityId, {
      chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress!,
    }));
    const request = transition({
      kind: 'upsert', revision: 1, executorIsLeft: true,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
    });
    expect((await applyEntityAccountTx(state, entityId, request, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(peer, owner.entityId, request, true, 1_000)).ok).toBe(true);
    await commitHankoStep(env, peer, state, 2_000);
    // The fixture commits the executor's approval directly instead of running its deferred job.
    state.deferredAccountProposals?.delete(entityId);
    await commitHankoStep(env, state, peer, 3_000);
    await commitHankoStep(env, peer, state, 4_000);
    const workspace = state.accounts.get(entityId)!.state.settlementWorkspace!;
    expect(workspace.status).toBe('ready_to_submit');
    intents.set(entityId, {
      workspaceHash: workspace.workspaceHash,
      actions: entityId === blocked ? [{ type: 'r2r', toEntityId: entityId, tokenId: 2, amount: 100n }] : [],
      broadcast: false,
    });
  }
  state.settlementContinuations = PersistentEntityCollectionMap.from(intents);
  commitEntityFrameCandidateState(state);
  const replica = env.state.eReplicas.get(`${owner.entityId}:${owner.signerId}`)!;
  const { outcome, workingReplica } = await applyEntityInput(env, replica, {
    ...owner, entityTxs: [{ type: 'chat', data: { from: owner.signerId, message: 'wake' } }],
  });
  expect(outcome.kind).toBe('committed');
  const after = workingReplica.state;
  expect(after.settlementContinuations?.get(blocked)).toEqual(intents.get(blocked));
  expect(after.accounts.get(blocked)?.pendingFrame).toBeUndefined();
  expect(after.jBatchState?.batch.settlements?.map(row => row.rightEntity) ?? []).toEqual([ready]);
  expect(after.settlementContinuations?.has(ready)).toBe(false);
  expect(state.settlementContinuations.size).toBe(2);
});
