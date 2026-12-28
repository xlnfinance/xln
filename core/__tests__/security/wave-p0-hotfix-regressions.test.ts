import { createEntityFrameCandidateState } from '../../entity/state-clone';
import { expect, test } from 'bun:test';
import {
  buildPreparedCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../extensions/cross-j';
import { extractCrossJurisdictionRouteFromTx } from '../../extensions/cross-j/boundary';
import { runtimeOutputRouteSigner } from '../../entity/auth/authorization';
import { handleRegisterCrossJurisdictionSwapEntityTx } from '../../entity/tx/handlers/cross-j/setup';
import { applyCommand, createBook, recordAcceptedUsdAskPrice } from '../../books/swap';
import { createEmptyEnv } from '../../runtime';
import type { EntityState } from '../../entity/types';
import type { EntityTx } from '../../types/entity-tx';
import { addr, entity, installJurisdictions, jref, makeJurisdiction, makeState } from '../helpers/cross-j';

test('Target Hub rejects over-cap registration before queuing cross_pull_lock with above-limit refusal', () => {
  const eth = makeJurisdiction('Ethereum', 1, '11', '12');
  const base = makeJurisdiction('Base', 8453, '21', '22');
  const sourceUser = entity('61');
  const sourceHub = entity('62');
  const targetHub = entity('63');
  const targetUser = entity('64');
  const sourceHubSigner = addr('65');
  const targetHubSigner = addr('67');
  const raw = withCanonicalCrossJurisdictionRouteHash({
    orderId: 'target-usd-cap-order',
    sourceSignerId: addr('66'),
    sourceHubSignerId: sourceHubSigner,
    targetHubSignerId: targetHubSigner,
    targetSignerId: addr('68'),
    source: {
      jurisdiction: jref(eth),
      entityId: sourceUser,
      counterpartyEntityId: sourceHub,
      tokenId: 1,
      amount: 100_000_000n,
    },
    target: {
      jurisdiction: jref(base),
      entityId: targetHub,
      counterpartyEntityId: targetUser,
      tokenId: 2,
      amount: 2_600n * 10n ** 18n + 1n,
    },
    status: 'intent',
    createdAt: 1_000,
    updatedAt: 1_000,
  });
  const prepared = buildPreparedCrossJurisdictionRoute(raw, {
    runtimeSeed: 'target-usd-cap-seed',
    now: 1_000,
  });

  let book = createBook({ bucketWidthTicks: 10_000n, maxOrders: 16, stpPolicy: 0 });
  book = applyCommand(book, {
    kind: 0,
    ownerId: 'maker',
    orderId: 'ask',
    side: 1,
    tif: 0,
    postOnly: false,
    priceTicks: 25_000_000n,
    qtyLots: 1_000_000n,
  }).state;
  const pricedBook = recordAcceptedUsdAskPrice(book, 25_000_000n);

  const state = makeState(targetHub, targetHubSigner, base, targetUser);
  state.profile.isHub = true;
  state.orderbookExt = {
    books: new Map([['1/2', pricedBook]]),
    orderPairs: new Map(),
    pairDimensions: new Map(),
    referrals: new Map(),
    hubProfile: {
      entityId: targetHub,
      name: 'target hub',
      spreadDistribution: {
        makerBps: 0,
        takerBps: 10_000,
        hubBps: 0,
        makerReferrerBps: 0,
        takerReferrerBps: 0,
      },
      referenceTokenId: 1,
      usdQuoteAuthorityEntityId: 'market-maker',
      minTradeSize: 0n,
    },
  };
  const env = createEmptyEnv('target-usd-cap-register');
  env.runtimeSeed = 'target-usd-cap-seed';
  installJurisdictions(env, eth, base);

  const res = handleRegisterCrossJurisdictionSwapEntityTx(createEntityFrameCandidateState(state), {
    type: 'registerCrossJurisdictionSwap',
    data: { route: { ...prepared, status: 'resting' } },
  }, env);
  expect(res.accountTxs).toBeUndefined();
  expect(res.newState.crossJurisdictionSwaps?.get(raw.orderId)?.status).toBe('cancelled');
  expect(res.newState.crossJurisdictionSwaps?.get(raw.orderId)?.openingRefusal).toBe('above-limit');
  expect(res.outputs).toHaveLength(1);
  expect(res.outputs[0]?.entityId).toBe(sourceHub);
  expect(res.outputs[0]?.entityTxs?.[0]).toMatchObject({
    type: 'requestCrossJurisdictionClear',
    data: { orderId: raw.orderId, openingRefusal: 'above-limit' },
  });
});

test('extractCrossJurisdictionRouteFromTx and runtimeOutputRouteSigner ignore string[] payment routes', () => {
  const target = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const stubState = {
    entityId: target,
    crossJurisdictionSwaps: new Map(),
  } as EntityState;

  const paymentTx: EntityTx = {
    type: 'directPayment',
    data: {
      targetEntityId: target,
      tokenId: 1,
      amount: 100n,
      route: [target],
      deliveryMode: 'direct',
    },
  };
  expect(extractCrossJurisdictionRouteFromTx(paymentTx)).toBeNull();
  expect(() => runtimeOutputRouteSigner(stubState, paymentTx)).not.toThrow();
  expect(runtimeOutputRouteSigner(stubState, paymentTx)).toBeNull();

  const htlcTx: EntityTx = {
    type: 'htlcPayment',
    data: {
      targetEntityId: target,
      tokenId: 1,
      amount: 100n,
      maxSenderDebit: 100n,
      route: [target],
      deliveryMode: 'instant',
    },
  };
  expect(extractCrossJurisdictionRouteFromTx(htlcTx)).toBeNull();
  expect(() => runtimeOutputRouteSigner(stubState, htlcTx)).not.toThrow();
  expect(runtimeOutputRouteSigner(stubState, htlcTx)).toBeNull();
});
