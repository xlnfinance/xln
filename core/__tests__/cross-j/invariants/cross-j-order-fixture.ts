import { expect } from 'bun:test';
import { createBook, createOrderbookExtState } from '../../../books/swap';
import { materializeCrossJurisdictionBookRemainder } from '../../../books/swap/cross-j';
import { replaceOrderbookPair } from '../../../books/swap/order-index';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { createBookIntentProgram } from '../../../entity/books/book-intents';
import { initCrontab } from '../../../entity/scheduler';
import type { EntityTxExecutionOptions } from '../../../entity/tx/apply';
import {
  buildCrossMarketOfferFromBookOrder,
  crossMarketOfferLots,
} from '../../../entity/tx/handlers/account/orderbook/helpers';
import type { EntityState } from '../../../entity/types';
import { buildPreparedCrossJurisdictionRoute } from '../../../extensions/cross-j';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { createEmptyEnv } from '../../../runtime';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import {
  addReplica,
  entity,
  installJurisdictions,
  jref,
  makeJurisdiction,
  makeState,
  registerTestSigner,
} from '../../helpers/cross-j';

export const CREATED_AT = 10_000;
export const DAY = 24 * 60 * 60 * 1_000;
export const SEC = 1_000;

export const buildFixture = (seed: string, opts?: { sourceChainId?: number; targetChainId?: number }) => {
  const env = createEmptyEnv(seed);
  const sourceHubSigner = registerTestSigner(env, seed, '1');
  const targetHubSigner = registerTestSigner(env, seed, '2');
  const sourceSigner = registerTestSigner(env, seed, '3');
  const targetSigner = registerTestSigner(env, seed, '4');
  // The lower chain ID determines which hub owns the book.
  const sourceJ = makeJurisdiction('Source', opts?.sourceChainId ?? 1, '11', '12');
  const targetJ = makeJurisdiction('Target', opts?.targetChainId ?? 8453, '21', '22');
  installJurisdictions(env, sourceJ, targetJ);
  const [sourceUserId, sourceHubId, targetHubId, targetUserId] = [entity('a1'), entity('a2'), entity('a3'), entity('a4')];

  const intent = (
    orderId: string,
    overrides: Partial<CrossJurisdictionSwapRoute> = {},
  ): CrossJurisdictionSwapRoute => ({
    orderId,
    sourceSignerId: sourceSigner,
    targetSignerId: targetSigner,
    sourceHubSignerId: sourceHubSigner,
    targetHubSignerId: targetHubSigner,
    source: {
      jurisdiction: jref(sourceJ),
      entityId: sourceUserId,
      counterpartyEntityId: sourceHubId,
      tokenId: 1,
      amount: 1_000_000_000n,
    },
    target: {
      jurisdiction: jref(targetJ),
      entityId: targetHubId,
      counterpartyEntityId: targetUserId,
      tokenId: 1,
      amount: 900_000_000n,
    },
    status: 'intent',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  });

  const resting = (orderId: string, overrides: Partial<CrossJurisdictionSwapRoute> = {}): CrossJurisdictionSwapRoute => ({
    ...buildPreparedCrossJurisdictionRoute(intent(orderId, overrides), { runtimeSeed: env.runtimeSeed!, now: CREATED_AT }),
    status: 'resting',
  });

  const sourceHub = makeState(sourceHubId, sourceHubSigner, sourceJ, sourceUserId);
  const targetHub = makeState(targetHubId, targetHubSigner, targetJ, targetUserId);
  const sourceUser = makeState(sourceUserId, sourceSigner, sourceJ, sourceHubId);
  const targetUser = makeState(targetUserId, targetSigner, targetJ, targetHubId);
  for (const s of [sourceHub, targetHub, sourceUser, targetUser]) {
    s.crontabState = initCrontab();
    s.timestamp = CREATED_AT;
  }
  addReplica(env, sourceHub, sourceHubSigner);
  addReplica(env, targetHub, targetHubSigner);
  addReplica(env, sourceUser, sourceSigner);
  addReplica(env, targetUser, targetSigner);

  return {
    env, sourceHub, targetHub, sourceUser, targetUser,
    sourceHubSigner, targetHubSigner, sourceSigner, targetSigner,
    sourceUserId, sourceHubId, targetHubId, targetUserId,
    sourceJ, targetJ, intent, resting,
  };
};

export const installCrossJBook = (state: EntityState, route: CrossJurisdictionSwapRoute): void => {
  state.orderbookExt = createOrderbookExtState({
    entityId: state.entityId,
    name: 'cross',
    minTradeSize: 0n,
    spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
    referenceTokenId: 1,
  });
  const offer = buildCrossMarketOfferFromBookOrder(state, `${route.source.entityId}:${route.orderId}`)!;
  const qtyLots = crossMarketOfferLots(offer);
  replaceOrderbookPair(state.orderbookExt, offer.pairId, createBook({ bucketWidthTicks: 10_000n, maxOrders: 100, stpPolicy: 1 }));
  materializeCrossJurisdictionBookRemainder(state, route, {
    pairId: offer.pairId,
    ownerId: offer.makerId,
    side: offer.side,
    priceTicks: offer.priceTicks,
    qtyLots,
  }, []);
};

export const optionsFor = (
  env: ReturnType<typeof createEmptyEnv>,
  state: EntityState,
  authorizedRuntimeOutput = false,
): EntityTxExecutionOptions => ({
  accountConsensusContext: createAccountConsensusContext(env, state),
  bookIntentSlot: createBookIntentProgram().openSlot(),
  storageChanges: [],
  candidateEffects: [],
  authorizedRuntimeOutput,
});

export const expectReject = async (fn: () => unknown, expectedCode: string): Promise<FailureDispositionError> => {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(FailureDispositionError);
    const typed = err as FailureDispositionError;
    expect(typed.disposition).toBe('reject');
    expect(typed.code).toBe(expectedCode);
    return typed;
  }
  throw new Error('EXPECTED_REJECT_FAILURE');
};
