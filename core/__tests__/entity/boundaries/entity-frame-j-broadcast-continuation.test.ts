import { describe, expect, test } from 'bun:test';

import type { EntityOutput } from '../../../entity/types';
import { filterEntityFrameBroadcastContinuations } from '../../../entity/consensus/j-prefix/broadcast-continuation';
import { assertEntityJBroadcastOrder } from '../../../entity/consensus/frame/application';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { applyEntityTx } from '../../../entity/tx/apply';
import { createEmptyEnv } from '../../../runtime';
import { entity, secret, makeState, makeJurisdiction } from '../../helpers/cross-j';
import { encodeJBatch, initJBatch } from '../../../jurisdiction/machine/batch';
import { keccak256 } from 'ethers';

const self = `0x${'11'.repeat(32)}`;
const signer = `0x${'22'.repeat(20)}`;
const broadcast = (): EntityOutput => ({
  entityId: self,
  signerId: signer,
  entityTxs: [{ type: 'j_broadcast', data: {} }],
});

describe('Entity-frame j_broadcast continuation ownership', () => {
  test('manual broadcast is unique and last so it owns all prior draft work', () => {
    const draft = { type: 'chat', data: { message: 'draft work' } } as never;
    const manual = { type: 'j_broadcast', data: {} } as never;
    expect(assertEntityJBroadcastOrder([draft, manual])).toBe(true);
    expect(() => assertEntityJBroadcastOrder([manual, draft]))
      .toThrow('ENTITY_J_BROADCAST_MUST_BE_LAST');
    expect(() => assertEntityJBroadcastOrder([manual, manual]))
      .toThrow('ENTITY_J_BROADCAST_DUPLICATE');
  });

  test('dedupes handler requests and preserves unrelated outputs', () => {
    const unrelated: EntityOutput = {
      entityId: `0x${'33'.repeat(32)}`,
      entityTxs: [{ type: 'chat', data: { message: 'preserve me' } }],
    };
    const request = broadcast();
    expect(filterEntityFrameBroadcastContinuations(
      [],
      [request, unrelated, request, broadcast()],
      { entityId: self },
      false,
    )).toEqual([broadcast(), unrelated]);
  });

  test('a manual broadcast owns the request, and a batch in flight latches it until that batch ends', () => {
    expect(filterEntityFrameBroadcastContinuations([], [broadcast()], { entityId: self }, true)).toEqual([]);
    const jBatchState = initJBatch();
    jBatchState.sentBatch = { entityNonce: 1 } as never;
    expect(filterEntityFrameBroadcastContinuations([], [broadcast()], { entityId: self, jBatchState }, false)).toEqual([]);
    expect(jBatchState.autoBroadcastDraft).toBeUndefined();
    jBatchState.batch.reserveToReserve.push({ receivingEntity: entity('33'), tokenId: 1, amount: 2n });
    expect(filterEntityFrameBroadcastContinuations([], [broadcast()], { entityId: self, jBatchState }, false)).toEqual([]);
    expect(jBatchState.autoBroadcastDraft).toBeUndefined();
    jBatchState.batch.revealSecrets.push({ transformer: `0x${'45'.repeat(20)}`, secret: secret('46') });
    expect(filterEntityFrameBroadcastContinuations([], [broadcast()], { entityId: self, jBatchState }, false)).toEqual([]);
    expect(jBatchState.autoBroadcastDraft).toBe(true);
    // A shared board owns the broadcast in this frame, but the previous batch is still in flight.
    delete jBatchState.autoBroadcastDraft;
    expect(filterEntityFrameBroadcastContinuations([], [broadcast()], { entityId: self, jBatchState }, true)).toEqual([]);
    expect(jBatchState.autoBroadcastDraft).toBe(true);
  });

  test('an earlier handler owns the only continuation for the frame', () => {
    expect(filterEntityFrameBroadcastContinuations(
      [broadcast()],
      [broadcast()],
      { entityId: self },
      false,
    )).toEqual([]);
  });

  test('registration-priority split leaves an unrelated remainder in the draft', () => {
    const batchState = initJBatch();
    const proofbody = {
      watchSeed: secret('44'),
      leftResponseSeconds: 10n,
      rightResponseSeconds: 10n,
      offdeltas: [],
      tokenIds: [],
      transformers: [],
    };
    batchState.batch.disputeStarts.push({
      counterentity: entity('55'),
      nonce: 1,
      proofbodyHash: secret('66'),
      initialProofbody: proofbody,
      watchSeed: proofbody.watchSeed,
      sig: '0x1234',
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    });
    batchState.batch.hashLadderRegistrations.push({
      fullHash: secret('67'),
      partialRoot: secret('68'),
      deadline: 100_000,
      witness: {
        fillRatio: 1,
        fullSecret: secret('00'),
        reveals: [secret('01'), secret('02'), secret('03'), secret('04')],
      },
    });
    batchState.batch.reserveToReserve.push({
      receivingEntity: entity('77'),
      tokenId: 1,
      amount: 5n,
    });

    const { selected, draft } = nextBroadcast(batchState, 1_000_000, true)!;
    expect(selected.hashLadderRegistrations).toHaveLength(1);
    expect(selected.disputeStarts).toEqual([]);
    expect(selected.reserveToReserve).toEqual([]);
    expect(draft.reserveToReserve).toHaveLength(1);
  });

  test('a reverting ERC-20 withdrawal cannot share processBatch with a counter-dispute', () => {
    const batchState = initJBatch();
    batchState.batch.counterDisputes.push({
      counterentity: entity('55'),
      counterNonce: 2,
      proposerIsLeft: true,
    } as never);
    batchState.batch.reserveToExternalToken.push({
      receivingEntity: entity('99'),
      tokenId: 1,
      amount: 7n,
    });

    const { selected, draft, batchClass } = nextBroadcast(batchState, 1_000_000, true)!;
    expect(batchClass).toBe('deadline');
    expect(selected.counterDisputes).toHaveLength(1);
    expect(selected.hashLadderRegistrations).toEqual([]);
    expect(selected.revealSecrets).toEqual([]);
    expect(selected.reserveToExternalToken).toEqual([]);
    expect(draft.counterDisputes).toEqual([]);
    expect(draft.reserveToExternalToken).toEqual([{
      receivingEntity: entity('99'),
      tokenId: 1,
      amount: 7n,
    }]);
  });

  test('a reverting ERC-20 withdrawal cannot share processBatch with a hash-ladder registration', () => {
    const batchState = initJBatch();
    batchState.batch.hashLadderRegistrations.push({
      fullHash: secret('67'),
      partialRoot: secret('68'),
      deadline: 100_000,
      witness: {
        fillRatio: 1,
        fullSecret: secret('00'),
        reveals: [secret('01'), secret('02'), secret('03'), secret('04')],
      },
    });
    batchState.batch.reserveToExternalToken.push({
      receivingEntity: entity('99'),
      tokenId: 1,
      amount: 7n,
    });

    const { selected, draft, batchClass } = nextBroadcast(batchState, 1_000_000, true)!;
    expect(batchClass).toBe('deadline');
    expect(selected.hashLadderRegistrations).toHaveLength(1);
    expect(selected.reserveToExternalToken).toEqual([]);
    expect(draft.hashLadderRegistrations).toEqual([]);
    expect(draft.reserveToExternalToken).toHaveLength(1);
  });

  test('ordinary withdrawal-only drafts still broadcast as one batch', () => {
    const batchState = initJBatch();
    batchState.batch.reserveToExternalToken.push({
      receivingEntity: entity('99'),
      tokenId: 1,
      amount: 7n,
    });
    const { selected, draft, batchClass } = nextBroadcast(batchState, 1_000_000, false)!;
    expect(batchClass).toBe('ordinary');
    expect(selected.reserveToExternalToken).toHaveLength(1);
    expect(draft.reserveToExternalToken).toEqual([]);
  });
});


test('pending j_broadcast rejects only the retry and preserves the next user transaction', async () => {
  const state = makeState(self, signer, makeJurisdiction('source', 31337, 'a1', 'a2'));
  state.jBatchState = initJBatch();
  state.jBatchState.batch.reserveToReserve.push({ receivingEntity: entity('33'), tokenId: 1, amount: 2n });
  const encodedBatch = encodeJBatch(state.jBatchState.batch);
  state.jBatchState.sentBatch = {
    batch: state.jBatchState.batch, encodedBatch, batchHash: keccak256(encodedBatch),
    entityNonce: 1, firstSubmittedAt: state.timestamp, lastSubmittedAt: 0, submitAttempts: 0,
  };
  const pending = state.jBatchState.sentBatch;
  const env = createEmptyEnv('broadcast-retry');
  const rejected = await applyEntityTx(env, state, { type: 'j_broadcast', data: {} });
  expect(rejected.skippedError).toContain('SENT_BATCH_PENDING');
  expect(rejected.newState).toBe(state);
  expect(rejected.jOutputs).toHaveLength(0);
  const next = await applyEntityTx(env, rejected.newState, { type: 'chat', data: { from: signer, message: 'after retry' } });
  expect(next.skippedError).toBeUndefined();
  expect(next.newState.jBatchState!.sentBatch).toEqual(pending);
});
