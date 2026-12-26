import { expect, test } from 'bun:test';

import { deriveSignerAddressSync } from '../../../account/crypto';
import type { EntityState } from '../../../entity/types';
import {
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
} from '../../../extensions/cross-j';
import { crossJPullWindowEnd } from '../../../extensions/cross-j/deadlines';
import { createEmptyEnv } from '../../../runtime';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import {
  entity, getTestAccountForWrite, installJurisdictions, jref, makeJurisdiction, makeState, registerTestSigner, registryRevealEvent, secret,
} from '../../helpers/cross-j';
import { applyJEventRange } from '../../helpers/j-history';

/**
 * Counterexample regressions for Depository.hashLadderReveals(ladderHash, latest) parity:
 * partial and full (0xFFFF) track independent timestamps, so a late 0xFFFF raise or a
 * lower/equal late partial write never voids a timely partial reveal on Source.
 */
const SEED = 'source-late-full';
const sourceJ = makeJurisdiction('source', 1, '11', '12');
const targetJ = makeJurisdiction('target', 2, '21', '22');
const signerOf = (slot: string) => deriveSignerAddressSync(SEED, slot);

const setupSourceParty = (disputeStartTimestamp: number) => {
  const windowEnd = crossJPullWindowEnd(true, disputeStartTimestamp);
  const env = createEmptyEnv(SEED);
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  installJurisdictions(env, sourceJ, targetJ);
  const userSigner = registerTestSigner(env, SEED, '1');
  const route: CrossJurisdictionSwapRoute = {
    ...buildPreparedCrossJurisdictionRoute({
      orderId: 'late-full-order',
      sourceSignerId: userSigner,
      sourceHubSignerId: signerOf('2'),
      targetHubSignerId: signerOf('3'),
      targetSignerId: signerOf('4'),
      source: { jurisdiction: jref(sourceJ), entityId: entity('01'), counterpartyEntityId: entity('02'), tokenId: 1, amount: 1000n },
      target: { jurisdiction: jref(targetJ), entityId: entity('03'), counterpartyEntityId: entity('04'), tokenId: 1, amount: 900n },
      status: 'intent',
      createdAt: 1_000,
      updatedAt: 1_000,
    }, { runtimeSeed: SEED, now: 1_000 }),
    status: 'resting',
  };
  const state = makeState(entity('01'), userSigner, sourceJ, entity('02'));
  const account = getTestAccountForWrite(state, entity('02'));
  // Active Source dispute whose Pull reveal window closes at `windowEnd`.
  account.activeDispute = {
    startedByLeft: false,
    initialProofbodyHash: secret('aa'),
    initialNonce: 1,
    initialProposerIsLeft: false,
    disputeTimeout: windowEnd,
    disputeStartTimestamp,
    jNonce: 1,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    starterCounterProofbodyHash: secret('00'),
  };
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const reveal = (fillRatio: number) =>
    buildCrossJurisdictionPullReveal(route, fillRatio, deriveCrossJurisdictionPrivateSeed(SEED, route));
  let height = state.lastFinalizedJHeight;
  const observeAt = async (on: EntityState, fillRatio: number, raisedAt: number) => {
    height += 1;
    return applyJEventRange(on, {
      from: userSigner,
      event: registryRevealEvent(route.sourcePull!, reveal(fillRatio), raisedAt),
      observedAt: raisedAt,
      jurisdictionRef: jref(sourceJ),
      blockNumber: height,
      blockHash: secret(height.toString(16).padStart(2, '0')),
      transactionHash: secret('ef'),
    }, env);
  };
  return { route, state, windowEnd, observeAt };
};

test('late 0xFFFF full reveal never voids an earlier timely partial reveal on Source', async () => {
  const { route, state, windowEnd, observeAt } = setupSourceParty(2_000);
  const timely = await observeAt(state, 0x0123, windowEnd);
  expect(timely.newState.crossJurisdictionSwaps!.get(route.orderId)!.sourceRegistryFillRatio).toBe(0x0123);

  // Late full reveal (0xFFFF) arrives after windowEnd: contract keeps timely partial 0x0123.
  const lateFull = await observeAt(timely.newState, 0xffff, windowEnd + 50);
  expect(lateFull.newState.crossJurisdictionSwaps!.get(route.orderId)!.sourceRegistryFillRatio).toBe(0x0123);
});

test('late equal/lower partial is ignored while late strictly higher partial voids Source reveal', async () => {
  const { route, state, windowEnd, observeAt } = setupSourceParty(2_000);
  const timely = await observeAt(state, 0x0123, windowEnd);
  expect(timely.newState.crossJurisdictionSwaps!.get(route.orderId)!.sourceRegistryFillRatio).toBe(0x0123);

  // Lower and equal late partials are ignored on-chain (HashLadderRegistry.sol:62).
  const lateLower = await observeAt(timely.newState, 0x0100, windowEnd + 10);
  expect(lateLower.newState.crossJurisdictionSwaps!.get(route.orderId)!.sourceRegistryFillRatio).toBe(0x0123);
  const lateEqual = await observeAt(lateLower.newState, 0x0123, windowEnd + 20);
  expect(lateEqual.newState.crossJurisdictionSwaps!.get(route.orderId)!.sourceRegistryFillRatio).toBe(0x0123);

  // Strictly higher late partial updates partialRaisedAt past windowEnd -> Source pays 0.
  const lateHigher = await observeAt(lateEqual.newState, 0x0234, windowEnd + 30);
  expect(lateHigher.newState.crossJurisdictionSwaps!.get(route.orderId)!.sourceRegistryFillRatio).toBe(0);
});
