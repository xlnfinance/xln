import { commitEntityFrameCandidateState, createEntityFrameCandidateState } from '../../../entity/state-clone';
import { expect, test } from 'bun:test';

import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { createEmptyEnv } from '../../../runtime';
import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';
import { buildSignedEntityCommand } from '../../../entity/command';
import { signedEntityCommandTx } from '../../../entity/command/command-codec';
import { generateLazyEntityId } from '../../../entity/factory';
import { createEmptyBatch } from '../../../jurisdiction/machine/batch';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { handleJClearBatch } from '../../../entity/tx/handlers/j-batch/j-clear-batch';
import type { EntityState } from '../../../entity/types';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import { makeAccount, openWritableEntityAccounts, makeJurisdiction, makeState, entity, registerTestSigner } from '../../helpers/cross-j';

const signedBatch = (signerId = `0x${'33'.repeat(20)}`, entityId = entity('31')) => {
  const counterpartyId = entity('32');
  const state = makeState(entityId, signerId, makeJurisdiction('abort-overlay', 31_337, '34', '35'));
  const account = makeAccount(entityId, counterpartyId);
  account.activeDispute = {
    startedByLeft: true,
    disputeTimeout: 1_700_000_123,
    disputeStartTimestamp: 1_700_000_000,
    initialProofbodyHash: `0x${'36'.repeat(32)}`,
    initialNonce: 5,
    finalizeQueued: true,
  };
  account.shadow.rebalance.submittedAtByToken = PersistentAccountStateMap.fromEntries('rebalanceShadowSubmitted', [[1, 900]]);
  openWritableEntityAccounts(state).set(counterpartyId, account);
  commitEntityFrameCandidateState(state);
  const certifiedRoot = state.accounts.rootHash();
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
        reserveToCollateral: [{ tokenId: 1, receivingEntity: entityId, pairs: [{ entity: counterpartyId, amount: 5n }] }],
        disputeFinalizations: [{
          counterentity: counterpartyId,
          initialNonce: 5,
          finalNonce: 5,
          initialProofbodyHash: `0x${'36'.repeat(32)}`,
          finalProofbody: {
            watchSeed: `0x${'37'.repeat(32)}`,
            leftResponseSeconds: 10,
            rightResponseSeconds: 10,
            offdeltas: [],
            tokenIds: [],
            transformers: [],
          },
          starterArguments: '0x',
          otherArguments: '0x',
          sig: '0x',
          startedByLeft: true,
          cooperative: false,
        }],
      },
      batchHash: `0x${'38'.repeat(32)}`,
      encodedBatch: '0x',
      entityNonce: 1,
      firstSubmittedAt: 1_000,
      lastSubmittedAt: 1_000,
    },
  };

  return { state, counterpartyId, certifiedRoot };
};

const submitted = (state: EntityState, accountId: string): number | undefined =>
  state.accounts.get(accountId)?.shadow.rebalance.submittedAtByToken.get(1);

test('dropping a batch claims an Account overlay without mutating the certified base', async () => {
  const { state, counterpartyId, certifiedRoot } = signedBatch();
  const result = await handleJAbortSentBatch(createEntityFrameCandidateState(state), {
      type: 'j_abort_sent_batch',
      data: { reason: 'submit_failed', requeueToCurrent: false },
    }, createEmptyEnv('j-abort-account-overlay'));

  expect(submitted(state, counterpartyId)).toBe(900);
  expect(state.accounts.rootHash()).toBe(certifiedRoot);
  expect(submitted(result.newState, counterpartyId)).toBeUndefined();
  expect(result.newState.accounts.rootHash()).not.toBe(certifiedRoot);
});

// The Account counts each of them as done and nobody drafts it again: without its start the Account stays frozen for good.
test.each(['abort', 'clear'])('no command drops the queued steps of an open dispute: %s', async command => {
  const { state, counterpartyId } = signedBatch();
  const env = createEmptyEnv('keep-open-dispute-work');
  const { batch } = state.jBatchState!.sentBatch!;
  const [exit] = batch.disputeFinalizations;
  const [secret, forgotten] = [`0x${'41'.repeat(32)}`, `0x${'42'.repeat(32)}`];
  const hashlock = hashHtlcSecret(secret);
  state.paybook.entries = new Map([[hashlock, { hashlock, createdTimestamp: 1 }]]);
  // Only the first Account has an open dispute.
  const steps = (peer: string) => ({
    start: {
      counterentity: peer, nonce: 5, proposerIsLeft: true, proofbodyHash: exit!.initialProofbodyHash,
      initialProofbody: exit!.finalProofbody, watchSeed: exit!.finalProofbody.watchSeed, sig: '0x',
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: `0x${'00'.repeat(32)}`,
    },
    answer: {
      counterentity: peer, initialNonce: 5, initialProofbodyHash: exit!.initialProofbodyHash, counterNonce: 6,
      proposerIsLeft: true, counterProofbody: exit!.finalProofbody, sig: '0x',
    },
  });
  const [open, closed] = [steps(counterpartyId), steps(entity('39'))];
  const transformer = `0x${'43'.repeat(20)}`;
  const zero = `0x${'00'.repeat(32)}`;
  const claim = {
    fullHash: `0x${'44'.repeat(32)}`, partialRoot: `0x${'45'.repeat(32)}`,
    witness: { fillRatio: 0xffff, fullSecret: `0x${'46'.repeat(32)}`, reveals: [zero, zero, zero, zero] },
  };
  Object.assign(batch, {
    disputeStarts: [open.start, closed.start],
    counterDisputes: [open.answer, closed.answer],
    disputeFinalizations: [exit, { ...exit, counterentity: entity('39') }],
    revealSecrets: [{ transformer, secret }, { transformer, secret: forgotten }],
    hashLadderRegistrations: [claim],
  });
  const kept = {
    ...createEmptyBatch(),
    disputeStarts: [open.start], counterDisputes: [open.answer], disputeFinalizations: [exit],
    revealSecrets: [{ transformer, secret }], hashLadderRegistrations: [claim],
  };
  if (command === 'clear') {
    Object.assign(state.jBatchState!, { batch, sentBatch: undefined, status: 'accumulating' });
    const { newState: { jBatchState } } = await handleJClearBatch(createEntityFrameCandidateState(state), { type: 'j_clear_batch', data: {} }, env);
    expect(jBatchState).toMatchObject({ status: 'accumulating' });
    expect(jBatchState!.batch as unknown).toEqual(kept);
    return;
  }
  const { newState: { jBatchState }, outputs } = await handleJAbortSentBatch(createEntityFrameCandidateState(state), { type: 'j_abort_sent_batch', data: { requeueToCurrent: false } }, env);
  expect(jBatchState!.batch as unknown).toEqual(kept);
  expect(outputs.flatMap(output => output.entityTxs)).toEqual([{ type: 'j_broadcast', data: { automatic: true } }]);
});

test('a frame saves every Account it wrote, also one its handler did not name', async () => {
  const seed = 'submitted-latch-saved';
  const env = createEmptyEnv(seed);
  const signerId = registerTestSigner(env, seed);
  const { state, counterpartyId, certifiedRoot } = signedBatch(signerId, generateLazyEntityId([signerId], 1n).toLowerCase());
  const abort = buildCollectiveEntityProposalTx(signerId, [{
    type: 'j_abort_sent_batch', data: { reason: 'submit_failed', requeueToCurrent: false },
  }]);
  const command = signedEntityCommandTx(buildSignedEntityCommand(env, state, signerId, [abort]));
  const applied = await applyEntityFrameWithMaterializedTestInfraContext(env, state, [command], 2_000);
  expect(submitted(applied.newState, counterpartyId)).toBeUndefined();
  expect(applied.newState.accounts.rootHash()).not.toBe(certifiedRoot);
  // A checkpoint writes only the named Accounts. The root above is signed, so the store must hold this one.
  expect(applied.storageChanges).toContainEqual({ family: 'account', entityId: state.entityId, counterpartyId });
});

// A signed end can wait for the fill of a swap, and nothing passes it. The person signs again, and the answer goes first.
test('an answer that waits behind a signed end leaves before it once the person signs again', async () => {
  const { state } = signedBatch();
  const batches = state.jBatchState!;
  const end = batches.sentBatch!.batch.disputeFinalizations;
  batches.sentBatch!.batch = { ...createEmptyBatch(), disputeFinalizations: end };
  const { counterentity, initialNonce, initialProofbodyHash, finalProofbody: counterProofbody } = end[0]!;
  batches.batch = { ...createEmptyBatch(), counterDisputes: [{
    counterentity, initialNonce, initialProofbodyHash, counterNonce: 6, proposerIsLeft: false, counterProofbody, sig: '0x',
  }] };
  const aborted = await handleJAbortSentBatch(createEntityFrameCandidateState(state), {
    type: 'j_abort_sent_batch', data: { requeueToCurrent: true, reason: 'sign-again' },
  }, createEmptyEnv('abort-answer-first'));
  const next = nextBroadcast(aborted.newState.jBatchState!, 1_700_000_200, true)!;
  expect([next.selected.counterDisputes.length, next.selected.disputeFinalizations.length]).toEqual([1, 0]);
  expect(next.draft.disputeFinalizations).toHaveLength(1);
});
