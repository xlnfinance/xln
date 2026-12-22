import { describe, expect, test } from 'bun:test';

import {
  batchAddHashLadderRegistration,
  createEmptyBatch,
  initJBatch,
} from '../../../jurisdiction/machine/batch';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import {
  scrubDisputeFinalizationsForCounterparty,
  scrubDisputeStartsForCounterparty,
  scrubOpsSupersededByObservedCounter,
  scrubSourceHashLadderRegistrationsForCounterparty,
} from '../../../entity/tx/dispute-finalize-guards';
import { hashProofBodyStruct } from '../../../protocol/dispute/proof-builder';
import {
  sentBatchOwnsDisputeFinalityAck,
  terminalizeCrossJurisdictionRoutesOnFinality,
} from '../../../entity/tx/j-events';
import { getCrossJurisdictionCommittedFillAmounts } from '../../../extensions/cross-j';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { addr, entity, jref, makeJurisdiction, makeState } from '../../helpers/cross-j';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';

const hash = (byte: string): string => `0x${byte.repeat(64)}`;

const registration = (deadline = 100) => ({
  fullHash: hash('1'),
  partialRoot: hash('2'),
  deadline,
  witness: {
    fillRatio: 0x1000,
    fullSecret: hash('0'),
    reveals: [hash('3'), hash('4'), hash('5'), hash('6')] as [string, string, string, string],
  },
});

describe('hash-ladder / dispute batch ordering', () => {
  test('self-sender finality keeps a sent batch only with its exact Hanko batch nonce', () => {
    const self = entity('41');
    const counterparty = entity('42');
    const initialProofbodyHash = hash('7');
    const state = makeState(self, addr('71'), makeJurisdiction('Ethereum', 1, '11', '12'), counterparty);
    const sent = createEmptyBatch();
    sent.disputeFinalizations.push({ counterentity: counterparty, initialProofbodyHash } as never);
    state.jBatchState = initJBatch();
    state.jBatchState.sentBatch = {
      batch: sent,
      batchHash: hash('8'),
      encodedBatch: '0x',
      entityNonce: 7,
      firstSubmittedAt: 1,
      lastSubmittedAt: 1,
      submitAttempts: 1,
    };

    expect(sentBatchOwnsDisputeFinalityAck(state, counterparty, initialProofbodyHash, undefined)).toBe(false);
    expect(sentBatchOwnsDisputeFinalityAck(state, counterparty, initialProofbodyHash, 6)).toBe(false);
    expect(sentBatchOwnsDisputeFinalityAck(state, counterparty, initialProofbodyHash, 7)).toBe(true);
  });

  test('competing start removes only unmineable starts and preserves independent reveals', () => {
    const counterparty = entity('52');
    const batch = createEmptyBatch();
    batch.disputeStarts.push({ counterentity: counterparty } as never);
    batch.disputeStarts.push({ counterentity: entity('53') } as never);
    batch.hashLadderRegistrations.push(registration());

    expect(scrubDisputeStartsForCounterparty(batch, counterparty)).toBe(1);
    expect(batch.disputeStarts).toHaveLength(1);
    expect(batch.hashLadderRegistrations).toHaveLength(1);
  });

  test('external finality removes only the Source reveals of that Account and preserves the others', () => {
    const hub = entity('61');
    const counterparty = entity('62');
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const state = makeState(hub, addr('64'), eth, counterparty);
    const sourceRoute = (orderId: string, user: string, deadline: number) => ({
      orderId,
      source: { jurisdiction: jref(eth), entityId: user, counterpartyEntityId: hub },
      target: { jurisdiction: 'elsewhere', entityId: entity('65'), counterpartyEntityId: entity('66') },
      sourcePull: { fullHash: hash('1'), partialRoot: hash('2'), deadline },
      targetPull: { fullHash: hash('1'), partialRoot: hash('2'), deadline: deadline + 3600 },
    }) as unknown as CrossJurisdictionSwapRoute;
    state.crossJurisdictionSwaps = new Map([
      ['closed', sourceRoute('closed', counterparty, 100)],
      ['other-user', sourceRoute('other-user', entity('63'), 200)],
    ]);
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push({ counterentity: counterparty } as never);
    // This Account's reveal, the same ladder for another deadline, another user's, and one no route here knows.
    batch.hashLadderRegistrations.push(registration(100), registration(3700), registration(200), registration(300));

    expect(scrubDisputeFinalizationsForCounterparty(batch, counterparty)).toBe(1);
    expect(scrubSourceHashLadderRegistrationsForCounterparty(state, batch, counterparty)).toBe(1);
    expect(batch.disputeFinalizations).toHaveLength(0);
    expect(batch.hashLadderRegistrations.map(({ deadline }) => deadline)).toEqual([3700, 200, 300]);
  });

  test('observed counter-proof preserves a strictly better queued branch', () => {
    const counterparty = entity('69');
    const body = {
      watchSeed: hash('9'),
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [],
      tokenIds: [],
      transformers: [],
    };
    const observedHash = hashProofBodyStruct(body);
    const batch = createEmptyBatch();
    batch.counterDisputes.push(
      { counterentity: counterparty, counterNonce: 9, proposerIsLeft: false, counterProofbody: body } as never,
      { counterentity: counterparty, counterNonce: 10, proposerIsLeft: false, counterProofbody: body } as never,
      { counterentity: counterparty, counterNonce: 11, proposerIsLeft: false, counterProofbody: body } as never,
    );

    expect(scrubOpsSupersededByObservedCounter(
      batch, counterparty, 10, false, observedHash, false,
    )).toBe(2);
    expect(batch.counterDisputes.map(item => item.counterNonce)).toEqual([11]);

    batch.counterDisputes.push(
      { counterentity: counterparty, counterNonce: 10, proposerIsLeft: false, counterProofbody: body } as never,
    );
    expect(scrubOpsSupersededByObservedCounter(
      batch, counterparty, 10, false, observedHash, true,
    )).toBe(0);
    expect(batch.counterDisputes.map(item => item.counterNonce)).toEqual([11, 10]);
  });

  test('broadcast publishes accepted reveal evidence before a queued finalization', () => {
    const counterparty = entity('72');
    const state = initJBatch();
    batchAddHashLadderRegistration(state, registration());
    state.batch.disputeFinalizations.push({ counterentity: counterparty } as never);

    const { selected, draft: remainder } = nextBroadcast(state, 1_000_000)!;
    expect(selected.hashLadderRegistrations).toHaveLength(1);
    expect(selected.disputeFinalizations).toHaveLength(0);
    expect(remainder.hashLadderRegistrations).toHaveLength(0);
    expect(remainder.disputeFinalizations).toHaveLength(1);
  });

  test('route finality clears its own reveals without deleting public registry state', () => {
    const user = entity('81');
    const hub = entity('82');
    const state = makeState(user, addr('83'), makeJurisdiction('Base', 8453, '21', '22'), hub);
    const route = {
      orderId: 'terminal-reveal',
      makerEntityId: user,
      hubEntityId: hub,
      source: { jurisdiction: 'eth', entityId: user, counterpartyEntityId: hub, tokenId: 1, amount: 100n },
      sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      target: { jurisdiction: 'base', entityId: hub, counterpartyEntityId: user, tokenId: 1, amount: 90n },
      targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      status: 'resting',
      createdAt: 1,
      updatedAt: 1,
      sourceRegistryFillRatio: 0x1000,
      sourceReveal: registration().witness,
    } as CrossJurisdictionSwapRoute;
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);
    state.jBatchState = initJBatch();

    const candidate = createEntityFrameCandidateState(state);
    terminalizeCrossJurisdictionRoutesOnFinality(candidate, [{ route, settledRatio: 0 }]);
    const terminal = candidate.crossJurisdictionSwaps!.get(route.orderId)!;
    expect(terminal.sourceReveal).toBeUndefined();
    expect(terminal.sourceRegistryFillRatio).toBe(0x1000);
    expect(terminal.status).toBe('cancelled');
    expect(route.status).toBe('resting');

    // The order shows what the chain paid, also when this side never saw a fill.
    const paid = createEntityFrameCandidateState(state);
    terminalizeCrossJurisdictionRoutesOnFinality(paid, [{ route, settledRatio: 32_768 }]);
    const settled = paid.crossJurisdictionSwaps!.get(route.orderId)!;
    expect(settled.status).toBe('settled');
    expect(getCrossJurisdictionCommittedFillAmounts(settled)).toMatchObject({ filledSourceAmount: 50n, filledTargetAmount: 45n });
  });

  test('Account finality cancels a raw cross-j intent before any Pull exposure exists', () => {
    const user = entity('91');
    const hub = entity('92');
    const state = makeState(hub, addr('93'), makeJurisdiction('Ethereum', 1, '11', '12'), user);
    const route = {
      orderId: 'raw-intent-finality',
      makerEntityId: user,
      hubEntityId: hub,
      source: { jurisdiction: 'eth', entityId: user, counterpartyEntityId: hub, tokenId: 1, amount: 100n },
      sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      target: { jurisdiction: 'base', entityId: entity('94'), counterpartyEntityId: entity('95'), tokenId: 1, amount: 90n },
      targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      status: 'intent',
      createdAt: 1,
      updatedAt: 1,
    } as CrossJurisdictionSwapRoute;
    state.crossJurisdictionSwaps = new Map([[route.orderId, route]]);

    const candidate = createEntityFrameCandidateState(state);
    terminalizeCrossJurisdictionRoutesOnFinality(candidate, [{ route, settledRatio: 0 }]);
    const terminal = candidate.crossJurisdictionSwaps!.get(route.orderId)!;
    expect(terminal.status).toBe('cancelled');
    expect(terminal.sourcePull).toBeUndefined();
    expect(terminal.targetPull).toBeUndefined();
    expect(route.status).toBe('intent');
  });
});
