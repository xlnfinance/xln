import { expect, test } from 'bun:test';
import { createDefaultDelta } from '../../../account/state/delta';
import { applyCommand, createBook, createOrderbookExtState, recordAcceptedUsdAskPrice } from '../../../books/swap';
import {
  appendDefaultProposerCrossJMaterializations,
} from '../../../entity/transition/cross-j-proposer-materialization';
import { handleAdmitCrossJurisdictionBookOrderEntityTx } from '../../../entity/tx/handlers/cross-j/book-order';
import { storeCrossJurisdictionRoute } from '../../../entity/tx/handlers/cross-j/route-lifetime';
import {
  handleMaterializeCrossJurisdictionSwapEntityTx,
  handleRegisterCrossJurisdictionSwapEntityTx,
} from '../../../entity/tx/handlers/cross-j/setup';
import {
  buildPreparedCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j';
import { getCrossJurisdictionLocalUsdCapError } from '../../../extensions/cross-j/orderbook';
import { getTestAccountForWrite, jref, putTestAccountDelta } from '../../helpers/cross-j';
import { CREATED_AT, buildFixture, expectReject, optionsFor } from './cross-j-order-fixture';

test('the proposer skips oversized orders and invalid routes leave no orders or timers', async () => {
  const f = buildFixture('order-cap');
  const sourceHubAcc = getTestAccountForWrite(f.sourceHub, f.sourceUserId);
  const delta2 = createDefaultDelta(2);
  delta2.leftCreditLimit = 10n ** 30n;
  delta2.rightCreditLimit = 10n ** 30n;
  putTestAccountDelta(sourceHubAcc, delta2);

  // At $2,500 per WETH this order exceeds the $6.5 million limit.
  let book = createBook({ bucketWidthTicks: 10_000n, maxOrders: 16, stpPolicy: 0 });
  book = applyCommand(book, {
    kind: 0, ownerId: 'maker', orderId: 'ask', side: 1, tif: 0, postOnly: false,
    priceTicks: 25_000_000n, qtyLots: 1_000_000n,
  }).state;
  book = recordAcceptedUsdAskPrice(book, 25_000_000n);
  f.sourceHub.orderbookExt = {
    ...createOrderbookExtState({
      entityId: f.sourceHubId, name: 'risk', minTradeSize: 0n,
      spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
      referenceTokenId: 1,
    }),
    books: new Map([['1/2', book]]),
    hubProfile: {
      entityId: f.sourceHubId, name: 'risk', minTradeSize: 0n,
      spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
      referenceTokenId: 1, usdQuoteAuthorityEntityId: 'market-maker',
    },
  };
  const bigIntent = withCanonicalCrossJurisdictionRouteHash(f.intent('0000-cap', {
    source: { jurisdiction: jref(f.sourceJ), entityId: f.sourceUserId, counterpartyEntityId: f.sourceHubId, tokenId: 2, amount: 3_000n * 10n ** 18n },
    target: { jurisdiction: jref(f.targetJ), entityId: f.targetHubId, counterpartyEntityId: f.targetUserId, tokenId: 1, amount: 7_500_000_000_000n },
  }));
  const okIntent = withCanonicalCrossJurisdictionRouteHash(f.intent('zzzz-ok', {
    source: { jurisdiction: jref(f.sourceJ), entityId: f.sourceUserId, counterpartyEntityId: f.sourceHubId, tokenId: 1, amount: 1_000_000_000n },
    target: { jurisdiction: jref(f.targetJ), entityId: f.targetHubId, counterpartyEntityId: f.targetUserId, tokenId: 1, amount: 900_000_000n },
  }));
  storeCrossJurisdictionRoute(f.sourceHub, bigIntent);
  storeCrossJurisdictionRoute(f.sourceHub, okIntent);

  // The order stays in the intent phase.
  const prepared = buildPreparedCrossJurisdictionRoute(bigIntent, { runtimeSeed: f.env.runtimeSeed!, now: CREATED_AT });
  const mat = await handleMaterializeCrossJurisdictionSwapEntityTx(f.sourceHub, {
    type: 'materializeCrossJurisdictionSwap',
    data: { proposerSignerId: f.sourceHubSigner, route: prepared },
  }, f.env, optionsFor(f.env, f.sourceHub));
  expect(mat.outputs).toEqual([]);
  expect(mat.newState.crossJurisdictionSwaps?.get('0000-cap')?.status).toBe('intent');

  // The next eligible order can still use the proposal slot.
  f.env.state.timestamp = CREATED_AT;
  const replica = f.env.state.eReplicas.get(`${f.sourceHubId}:${f.sourceHubSigner}`)!;
  replica.state = f.sourceHub;
  const proposed = appendDefaultProposerCrossJMaterializations(f.env, replica, []);
  const materializedIds = proposed
    .filter((tx): tx is Extract<typeof tx, { type: 'materializeCrossJurisdictionSwap' }> => tx.type === 'materializeCrossJurisdictionSwap')
    .map(tx => tx.data.route.orderId);
  expect(materializedIds).toEqual(['zzzz-ok']);

  // A volatile reference token invalidates the quote configuration.
  f.sourceHub.orderbookExt.hubProfile!.referenceTokenId = 2;
  const badCapIntent = withCanonicalCrossJurisdictionRouteHash(f.intent('bad-cap-ref', {
    source: { jurisdiction: jref(f.sourceJ), entityId: f.sourceUserId, counterpartyEntityId: f.sourceHubId, tokenId: 2, amount: 10n ** 18n },
    target: { jurisdiction: jref(f.targetJ), entityId: f.targetHubId, counterpartyEntityId: f.targetUserId, tokenId: 1, amount: 2_500_000_000n },
  }));
  storeCrossJurisdictionRoute(f.sourceHub, badCapIntent);
  expect(getCrossJurisdictionLocalUsdCapError(f.sourceHub, badCapIntent)).toContain('CROSS_J_BOOK_USD_REFERENCE_INVALID');
  const remaining = appendDefaultProposerCrossJMaterializations(f.env, replica, []);
  expect(remaining.flatMap(tx => tx.type === 'materializeCrossJurisdictionSwap' ? [tx.data.route.orderId] : []))
    .toEqual(['zzzz-ok']);
  const badCapPrepared = buildPreparedCrossJurisdictionRoute(badCapIntent, { runtimeSeed: f.env.runtimeSeed!, now: CREATED_AT });
  await expectReject(() => handleMaterializeCrossJurisdictionSwapEntityTx(f.sourceHub, {
    type: 'materializeCrossJurisdictionSwap',
    data: { proposerSignerId: f.sourceHubSigner, route: badCapPrepared },
  }, f.env, optionsFor(f.env, f.sourceHub)), 'CROSS_J_BOOK_USD_CAP_ERROR');

  // Registration checks the prepared route before scheduling any work.
  const fReg = buildFixture('register-route');
  const badPrepared = withCanonicalCrossJurisdictionRouteHash({
    ...fReg.resting('bad-reg'),
    sourcePull: { ...fReg.resting('bad-reg').sourcePull!, pullId: `0x${'cd'.repeat(32)}` },
  });
  await expectReject(() => handleRegisterCrossJurisdictionSwapEntityTx(fReg.sourceHub, {
    type: 'registerCrossJurisdictionSwap',
    data: { route: badPrepared },
  }, fReg.env, optionsFor(fReg.env, fReg.sourceHub)), 'CROSS_J_REGISTER_ROUTE_INVALID');
  expect(fReg.sourceHub.crossJurisdictionSwaps?.has('bad-reg') ?? false).toBe(false);
  expect(fReg.sourceHub.crontabState?.hooks.has('cross-j-route:bad-reg')).toBe(false);

  // The same hub cannot take both legs.
  const { routeHash: _dropHash, ...dualBase } = fReg.resting('dual-leg');
  const dualLeg = withCanonicalCrossJurisdictionRouteHash({
    ...dualBase,
    target: { ...dualBase.target, entityId: fReg.sourceHubId },
  });
  await expectReject(() => handleRegisterCrossJurisdictionSwapEntityTx(fReg.sourceHub, {
    type: 'registerCrossJurisdictionSwap',
    data: { route: dualLeg },
  }, fReg.env, optionsFor(fReg.env, fReg.sourceHub)), 'CROSS_J_REGISTER_DUAL_LEG_INVALID');
});

test('the target hub refuses orders during dispute preparation and an active dispute', async () => {
  const f = buildFixture('target-disputed', { sourceChainId: 8453, targetChainId: 1 });
  const route = f.resting('tgt-disputed');
  storeCrossJurisdictionRoute(f.targetHub, route);

  for (const badStatus of ['dispute_preparing', 'disputed'] as const) {
    getTestAccountForWrite(f.targetHub, f.targetUserId).status = badStatus;
    const admitted = await handleAdmitCrossJurisdictionBookOrderEntityTx(f.targetHub, {
      type: 'admitCrossJurisdictionBookOrder',
      data: { orderId: 'tgt-disputed' },
    }, f.env, optionsFor(f.env, f.targetHub));
    expect(admitted.swapOffersCreated).toEqual([]);
  }
});
