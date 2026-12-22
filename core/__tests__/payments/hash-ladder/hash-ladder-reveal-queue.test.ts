import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import {
  isSourceRevealUnderway,
  isSourceRevealWindowExpired,
  queueSourceReveal,
} from '../../../entity/tx/j-events-htlc';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import {
  batchAddHashLadderRegistration,
  createEmptyBatch,
  initJBatch,
  type HashLadderRegistration,
} from '../../../jurisdiction/machine/batch';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const DEADLINE = 11;
const ORDER = 'reveal-queue';
const eth = makeJurisdiction('Ethereum', 1, '11', '12');

const reveal = (fillRatio: number) => ({
  fillRatio,
  reveals: ['33', '44', '55', '66'].map(byte => `0x${byte.repeat(32)}`) as [string, string, string, string],
});

const sourceHubState = () => {
  const hub = entity('5a');
  const user = entity('5b');
  const state = createEntityFrameCandidateState(makeState(hub, addr('5c'), eth, user));
  state.timestamp = 1_000;
  const route: CrossJurisdictionSwapRoute = {
    orderId: ORDER,
    makerEntityId: user,
    hubEntityId: hub,
    source: { jurisdiction: 'eth', entityId: user, counterpartyEntityId: hub, tokenId: 1, amount: 100n },
    sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    target: { jurisdiction: 'base', entityId: entity('5d'), counterpartyEntityId: entity('5e'), tokenId: 1, amount: 90n },
    targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    sourcePull: {
      pullId: 'source-pull',
      deadline: DEADLINE,
      tokenId: 1,
      amount: 100n,
      signedAmount: 100n,
      fullHash: `0x${'11'.repeat(32)}`,
      partialRoot: `0x${'22'.repeat(32)}`,
    },
    status: 'resting',
    createdAt: 1,
    updatedAt: 1,
  };
  state.crossJurisdictionSwaps!.set(ORDER, route);
  return state;
};

const queuedRatios = (state: ReturnType<typeof sourceHubState>): number[] =>
  (state.jBatchState?.batch.hashLadderRegistrations ?? []).map(registration => registration.witness.fillRatio);

/** The broadcast took the draft; the chain has not answered yet. */
const sendDraft = (state: ReturnType<typeof sourceHubState>): void => {
  const jBatchState = state.jBatchState!;
  jBatchState.sentBatch = {
    batch: jBatchState.batch,
    batchHash: ethers.ZeroHash,
    encodedBatch: '0x',
    entityNonce: 1,
    firstSubmittedAt: 1,
    lastSubmittedAt: 1,
    submitAttempts: 1,
  };
  jBatchState.batch = createEmptyBatch();
};

test('Source reveal window includes the complete signed deadline second', () => {
  const deadlineSec = 1_700_000_123;
  expect(isSourceRevealWindowExpired(deadlineSec * 1_000, deadlineSec)).toBe(false);
  expect(isSourceRevealWindowExpired(deadlineSec * 1_000 + 999, deadlineSec)).toBe(false);
  expect(isSourceRevealWindowExpired((deadlineSec + 1) * 1_000, deadlineSec)).toBe(true);
});

describe('Source reveal queue', () => {
  test('takes a reveal through the whole deadline second and nothing after it', () => {
    const timely = sourceHubState();
    timely.timestamp = 11_999;
    expect(queueSourceReveal(timely, ORDER, reveal(0x1000))).toBe('queued');
    expect(timely.jBatchState!.batch.hashLadderRegistrations).toEqual([{
      fullHash: `0x${'11'.repeat(32)}`,
      partialRoot: `0x${'22'.repeat(32)}`,
      deadline: DEADLINE,
      witness: { fillRatio: 0x1000, fullSecret: ethers.ZeroHash, reveals: reveal(0x1000).reveals },
    }]);

    const late = sourceHubState();
    late.timestamp = 12_000;
    expect(queueSourceReveal(late, ORDER, reveal(0x1000))).toBe('source-window-expired');
    expect(late.jBatchState).toBeUndefined();
    // Nothing was disclosed, so nothing is latched either.
    expect(late.crossJurisdictionSwaps!.get(ORDER)!.sourceReveal).toBeUndefined();
  });

  test('never discloses a second ratio: two witnesses of one ladder combine into a larger one', () => {
    const state = sourceHubState();
    expect(queueSourceReveal(state, ORDER, reveal(0x0fff))).toBe('queued');
    // A late fill raised the committed ratio. 0x0fff beside 0x1000 would let anyone derive 0x1fff.
    expect(queueSourceReveal(state, ORDER, reveal(0x1000))).toBe('already-queued');
    sendDraft(state);
    expect(queueSourceReveal(state, ORDER, reveal(0x1000))).toBe('already-queued');
    delete state.jBatchState!.sentBatch;
    // Withdrawn and queued again: it is still the first witness.
    expect(queueSourceReveal(state, ORDER, reveal(0x1000))).toBe('queued');
    expect(queuedRatios(state)).toEqual([0x0fff]);
    expect(state.crossJurisdictionSwaps!.get(ORDER)!.sourceReveal?.fillRatio).toBe(0x0fff);
  });

  test("a stranger's smaller reveal does not take the place of the hub's own", () => {
    const state = sourceHubState();
    state.crossJurisdictionSwaps!.get(ORDER)!.sourceRegistryFillRatio = 0x0fff;
    expect(queueSourceReveal(state, ORDER, reveal(0x1000))).toBe('queued');
    expect(queuedRatios(state)).toEqual([0x1000]);
  });

  test('a slot that already pays the ratio needs no transaction, whoever wrote it', () => {
    for (const onChain of [0x1000, 0xffff]) {
      const state = sourceHubState();
      state.crossJurisdictionSwaps!.get(ORDER)!.sourceRegistryFillRatio = onChain;
      expect(queueSourceReveal(state, ORDER, reveal(0x1000))).toBe('already-queued');
      expect(queuedRatios(state)).toEqual([]);
      expect(isSourceRevealUnderway(state, state.crossJurisdictionSwaps!.get(ORDER)!)).toBe(true);
    }
  });

  test('a repeated request queues nothing while the first is in the draft or in flight', () => {
    const state = sourceHubState();
    expect(isSourceRevealUnderway(state, state.crossJurisdictionSwaps!.get(ORDER)!)).toBe(false);
    expect(queueSourceReveal(state, ORDER, reveal(0x0123))).toBe('queued');
    expect(queueSourceReveal(state, ORDER, reveal(0x0123))).toBe('already-queued');
    sendDraft(state);
    expect(queueSourceReveal(state, ORDER, reveal(0x0123))).toBe('already-queued');
    expect(queuedRatios(state)).toEqual([]);
  });

  test('a draft of any size takes it, and one queued behind a sent batch asks for the next broadcast', () => {
    const state = sourceHubState();
    state.jBatchState = initJBatch();
    sendDraft(state);
    for (let index = 0; index < 40; index += 1) {
      batchAddHashLadderRegistration(state.jBatchState, {
        fullHash: ethers.toBeHex(index + 100, 32),
        partialRoot: ethers.toBeHex(index + 200, 32),
        deadline: DEADLINE,
        witness: { ...reveal(1), fullSecret: ethers.ZeroHash },
      });
    }
    expect(queueSourceReveal(state, ORDER, reveal(0x1000))).toBe('queued');
    expect(queuedRatios(state)).toHaveLength(41);
    expect(state.jBatchState.autoBroadcastDraft).toBe(true);
  });

  test('an unusable ratio is a caller bug and stays loud', () => {
    for (const fillRatio of [0, -1, 1.5, 0x1_0000, Number.NaN]) {
      expect(() => queueSourceReveal(sourceHubState(), ORDER, reveal(fillRatio)))
        .toThrow('J_HASH_LADDER_FILL_RATIO_INVALID');
    }
  });
});

test('one registry slot waits in the draft once, with its highest ratio', () => {
  const state = initJBatch();
  const registration = (fillRatio: number, deadline = DEADLINE): HashLadderRegistration => ({
    fullHash: `0x${'aA'.repeat(32)}`,
    partialRoot: `0x${'22'.repeat(32)}`,
    deadline,
    witness: { ...reveal(fillRatio), fullSecret: ethers.ZeroHash },
  });
  const ratios = (): number[] => state.batch.hashLadderRegistrations.map(entry => entry.witness.fillRatio);
  batchAddHashLadderRegistration(state, registration(0x2000));
  for (const lower of [0x1000, 0x2000]) {
    batchAddHashLadderRegistration(state, { ...registration(lower), fullHash: `0x${'aa'.repeat(32)}` });
    expect(ratios()).toEqual([0x2000]);
  }
  batchAddHashLadderRegistration(state, registration(0x3000));
  expect(ratios()).toEqual([0x3000]);
  // The other leg has the same ladder and another deadline.
  batchAddHashLadderRegistration(state, registration(0x1000, DEADLINE + 3600));
  expect(ratios()).toEqual([0x3000, 0x1000]);
  expect(state.status).toBe('accumulating');
});
