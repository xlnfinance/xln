import { expect, test } from 'bun:test';
import {
  applyCrossJurisdictionFillProgress,
  cooperativeCrossJurisdictionSourceSpend,
  crossJurisdictionFillRatioAfter,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j';
import { buildCrossJurisdictionFillProgressData } from '../../../extensions/cross-j/fill-notice';
import {
  buildCrossJurisdictionCancelInstruction,
  buildCrossJurisdictionFillInstruction,
  buildCrossJurisdictionMarketOffer,
  getCrossJurisdictionRouteRemainingAmounts,
} from '../../../extensions/cross-j/orderbook';
import { normalizeSwapOfferForOrderbook } from '../../../books/swap/swap-execution';

test('cross-j one-leg sub-step preserves progress until full fill or cancellation', () => {
  // Same concrete amounts as Rust cross_j::tests::sub_step. A committed
  // 21845/65535 claims 1/1 of totals 3/5. Execution 1/2 would still claim
  // only 1 on source, so the Hub absorbs it without changing route progress.
  const route = withCanonicalCrossJurisdictionRouteHash({
    orderId: 'order-1',
    source: {
      jurisdiction: 'stack:1:0x1111111111111111111111111111111111111111',
      entityId: '0x2222222222222222222222222222222222222222222222222222222222222222', counterpartyEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111', tokenId: 1, amount: 3n,
    },
    target: {
      jurisdiction: 'stack:2:0x2222222222222222222222222222222222222222',
      entityId: '0x3333333333333333333333333333333333333333333333333333333333333333', counterpartyEntityId: '0x4444444444444444444444444444444444444444444444444444444444444444', tokenId: 1, amount: 5n,
    },
    status: 'partially_filled', createdAt: 1_000, updatedAt: 1_000,
    fillSeq: 1, cumulativeFillRatio: 21_845,
  });
  const offer = normalizeSwapOfferForOrderbook({
    offerId: route.orderId, fromEntity: '0x2222222222222222222222222222222222222222222222222222222222222222', toEntity: '0x1111111111111111111111111111111111111111111111111111111111111111',
    giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 2n,
    wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 4n,
    maxFee: 0n, minNetReceive: 4n, priceTicks: 20_000n, makerIsLeft: true,
    crossJurisdiction: route,
  }, '0x2222222222222222222222222222222222222222222222222222222222222222');
  const meta = buildCrossJurisdictionMarketOffer(offer, '0x1111111111111111111111111111111111111111111111111111111111111111');
  if (!meta) throw new Error('CROSS_J_TEST_META_MISSING');
  const orderId = '0x2222222222222222222222222222222222222222222222222222222222222222:order-1';
  const maker = route.source.entityId;
  // Fill 1/2 leaves less than one lot, so the rest is cancelled with it.
  const dust = buildCrossJurisdictionFillInstruction(maker, route.orderId, orderId, meta, { filledLots: 1n, weightedCost: 20_000n });
  expect(dust).toMatchObject({ fillSeq: 2, cancelRemainder: true, executionSourceAmount: 1n, executionTargetAmount: 2n });
  expect(crossJurisdictionFillRatioAfter(route, 1n + 2n)).toBe(21_845);
  const full = buildCrossJurisdictionFillInstruction(maker, route.orderId, orderId, meta, { filledLots: 2n, weightedCost: 40_000n });
  expect(full).toMatchObject({ fillSeq: 2, cancelRemainder: false });
  expect(crossJurisdictionFillRatioAfter(route, 1n + 4n)).toBe(65_535);
  expect(buildCrossJurisdictionCancelInstruction(maker, route.orderId, orderId, route))
    .toMatchObject({ fillSeq: 1, cancelRemainder: true, executionSourceAmount: 0n, executionTargetAmount: 0n });
});

test('cross-j multi-lot sub-step fill persists execution progress, shrinks remaining book liquidity, blocks oversell, and crosses step', () => {
  const maker = '0x2222222222222222222222222222222222222222222222222222222222222222';
  const hub = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const total = 100_000_000n;
  const route = withCanonicalCrossJurisdictionRouteHash({
    orderId: 'order-substep-multi',
    source: {
      jurisdiction: 'stack:1:0x1111111111111111111111111111111111111111',
      entityId: maker,
      counterpartyEntityId: hub,
      tokenId: 1,
      amount: total,
    },
    target: {
      jurisdiction: 'stack:2:0x2222222222222222222222222222222222222222',
      entityId: '0x3333333333333333333333333333333333333333333333333333333333333333',
      counterpartyEntityId: '0x4444444444444444444444444444444444444444444444444444444444444444',
      tokenId: 1,
      amount: total,
    },
    status: 'partially_filled',
    createdAt: 1_000,
    updatedAt: 1_000,
    fillSeq: 1,
    cumulativeFillRatio: 1,
    executionSourceAmount: 100n,
    executionTargetAmount: 100n,
  });
  const offer = normalizeSwapOfferForOrderbook({
    offerId: route.orderId,
    fromEntity: maker,
    toEntity: hub,
    giveTokenId: 1,
    giveTokenDecimals: 6,
    giveAmount: total,
    wantTokenId: 1,
    wantTokenDecimals: 6,
    wantAmount: total,
    maxFee: 0n,
    minNetReceive: total,
    priceTicks: 10_000n,
    makerIsLeft: true,
    crossJurisdiction: route,
  }, maker);
  const meta = buildCrossJurisdictionMarketOffer(offer, hub)!;
  const orderId = `${maker}:${route.orderId}`;

  const sub = buildCrossJurisdictionFillInstruction(maker, route.orderId, orderId, meta, {
    filledLots: 500n,
    weightedCost: 5_000_000n,
  })!;
  expect(sub).toMatchObject({ fillSeq: 2, cancelRemainder: false, executionSourceAmount: 500n, executionTargetAmount: 500n });

  const afterSub = applyCrossJurisdictionFillProgress(route, buildCrossJurisdictionFillProgressData(sub), 2_000)!;
  expect(afterSub).toMatchObject({
    status: 'partially_filled', fillSeq: 2, cumulativeFillRatio: 1, executionSourceAmount: 600n, executionTargetAmount: 600n,
  });
  expect(getCrossJurisdictionRouteRemainingAmounts(afterSub)).toMatchObject({
    sourceRemaining: total - 1_525n,
    targetRemaining: total - 1_525n,
  });

  const afterSubMeta = buildCrossJurisdictionMarketOffer({ ...offer, crossJurisdiction: afterSub }, hub)!;
  expect(() => buildCrossJurisdictionFillInstruction(maker, route.orderId, orderId, afterSubMeta, {
    filledLots: total,
    weightedCost: total * 10_000n,
  })).toThrow('CROSS_J_EXECUTION_EXCEEDS_ROUTE');

  const stepped = buildCrossJurisdictionFillInstruction(maker, route.orderId, orderId, afterSubMeta, {
    filledLots: 2_500n,
    weightedCost: 25_000_000n,
  })!;
  expect(stepped).toMatchObject({ fillSeq: 3, cancelRemainder: false });
  expect(applyCrossJurisdictionFillProgress(afterSub, buildCrossJurisdictionFillProgressData(stepped), 3_000))
    .toMatchObject({ cumulativeFillRatio: 3, executionTargetAmount: 3_100n });
});

test('cooperativeCrossJurisdictionSourceSpend applies buy-side fair-spend floor when settled target exceeds executed target', () => {
  const buyRoute = withCanonicalCrossJurisdictionRouteHash({
    orderId: 'order-buy-floor',
    source: {
      jurisdiction: 'stack:1:0x1111111111111111111111111111111111111111',
      entityId: '0x2222222222222222222222222222222222222222222222222222222222222222',
      counterpartyEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111',
      tokenId: 1,
      amount: 1_000_000n,
    },
    target: {
      jurisdiction: 'stack:2:0x2222222222222222222222222222222222222222',
      entityId: '0x3333333333333333333333333333333333333333333333333333333333333333',
      counterpartyEntityId: '0x4444444444444444444444444444444444444444444444444444444444444444',
      tokenId: 2,
      amount: 1_000_000n,
    },
    status: 'partially_filled',
    createdAt: 1_000,
    updatedAt: 1_000,
    fillSeq: 1,
    cumulativeFillRatio: 1_000,
    executionSourceAmount: 100n,
    executionTargetAmount: 200n,
  });
  expect(cooperativeCrossJurisdictionSourceSpend(buyRoute, 150n, 200n)).toBe(100n);
  expect(cooperativeCrossJurisdictionSourceSpend(buyRoute, 150n, 250n)).toBe(125n);
  expect(cooperativeCrossJurisdictionSourceSpend(buyRoute, 120n, 250n)).toBe(120n);
});
