import { expect, test } from 'bun:test';
import { withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { buildCrossJurisdictionFillProgressData, applyCrossJurisdictionExecutionProgress } from '../../../extensions/cross-j/fill-notice';
import {
  buildCrossJurisdictionCancelInstruction,
  buildCrossJurisdictionFillInstruction,
  buildCrossJurisdictionMarketOffer,
  getCrossJurisdictionRouteRemainingAmounts,
  planCrossJurisdictionFillInstruction,
} from '../../../extensions/cross-j/orderbook';
import { normalizeSwapOfferForOrderbook } from '../../../books/swap/swap-execution';

test('cross-j one-leg sub-step preserves progress until full fill or cancellation', () => {
  // Same concrete amounts as Rust cross_j::tests::sub_step. A committed
  // 21845/65535 claims 1/1 of totals 3/5. Execution 1/2 would still claim
  // only 1 on source, so the Hub absorbs it without changing route progress.
  const route = withCanonicalCrossJurisdictionRouteHash({
    orderId: 'order-1', makerEntityId: '0x2222222222222222222222222222222222222222222222222222222222222222', hubEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111',
    source: {
      jurisdiction: 'stack:1:0x1111111111111111111111111111111111111111',
      entityId: '0x2222222222222222222222222222222222222222222222222222222222222222', counterpartyEntityId: '0x1111111111111111111111111111111111111111111111111111111111111111', tokenId: 1, amount: 3n,
    },
    target: {
      jurisdiction: 'stack:2:0x2222222222222222222222222222222222222222',
      entityId: '0x3333333333333333333333333333333333333333333333333333333333333333', counterpartyEntityId: '0x4444444444444444444444444444444444444444444444444444444444444444', tokenId: 1, amount: 5n,
    },
    sourceDisputeConfig: { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 },
    targetDisputeConfig: { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 },
    status: 'partially_filled', createdAt: 1_000, updatedAt: 1_000, expiresAt: 61_000,
    fillSeq: 1, fillNumerator: 21_845n, fillDenominator: 65_535n, cumulativeFillRatio: 21_845,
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
  expect(buildCrossJurisdictionFillInstruction('0x2222222222222222222222222222222222222222222222222222222222222222', route.orderId, orderId, meta, {
    filledLots: 1n, weightedCost: 20_000n,
  })).toBeNull();
  expect(route.cumulativeFillRatio).toBe(21_845);
  const full = buildCrossJurisdictionFillInstruction('0x2222222222222222222222222222222222222222222222222222222222222222', route.orderId, orderId, meta, {
    filledLots: 2n, weightedCost: 40_000n,
  });
  expect(full).toMatchObject({ fillRatio: 65_535, fillSeq: 2, cancelRemainder: false });
  expect(buildCrossJurisdictionCancelInstruction('0x2222222222222222222222222222222222222222222222222222222222222222', route.orderId, orderId, route))
    .toMatchObject({ fillRatio: 21_845, fillSeq: 1, cancelRemainder: true });

  // Matcher planner records absorbed sub-step fill even on unmatchable dust remainder (`cancelRemainder: true`).
  const dustAbsorbed = planCrossJurisdictionFillInstruction(
    '0x2222222222222222222222222222222222222222222222222222222222222222',
    route.orderId,
    orderId,
    meta,
    { filledLots: 1n, weightedCost: 20_000n },
  );
  expect(dustAbsorbed.subStepAbsorbed).toBe(true);
  expect(dustAbsorbed.instruction).toMatchObject({
    fillRatio: 21_845,
    fillSeq: 2,
    cancelRemainder: true,
    executionSourceAmount: 1n,
    executionTargetAmount: 2n,
  });
});

test('cross-j multi-lot sub-step fill persists execution progress, shrinks remaining book liquidity, blocks oversell, and crosses step', () => {
  const maker = '0x2222222222222222222222222222222222222222222222222222222222222222';
  const hub = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const total = 100_000_000n;
  const route = withCanonicalCrossJurisdictionRouteHash({
    orderId: 'order-substep-multi',
    makerEntityId: maker,
    hubEntityId: hub,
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
    sourceDisputeConfig: { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 },
    targetDisputeConfig: { leftResponseSeconds: 3_600, rightResponseSeconds: 86_400 },
    status: 'partially_filled',
    createdAt: 1_000,
    updatedAt: 1_000,
    expiresAt: 61_000,
    fillSeq: 1,
    cumulativeFillRatio: 1,
    fillNumerator: 1n,
    fillDenominator: 65_535n,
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

  expect(buildCrossJurisdictionFillInstruction(maker, route.orderId, orderId, meta, {
    filledLots: 500n,
    weightedCost: 5_000_000n,
  })).toBeNull();

  const plannedSub = planCrossJurisdictionFillInstruction(maker, route.orderId, orderId, meta, {
    filledLots: 500n,
    weightedCost: 5_000_000n,
  });
  expect(plannedSub.subStepAbsorbed).toBe(true);
  expect(plannedSub.instruction).toMatchObject({
    fillRatio: 1,
    fillSeq: 2,
    cancelRemainder: false,
    executionSourceAmount: 500n,
    executionTargetAmount: 500n,
  });

  const subProgress = buildCrossJurisdictionFillProgressData(plannedSub.instruction!);
  const afterSub = structuredClone(route);
  afterSub.status = 'partially_filled';
  afterSub.fillSeq = subProgress.fillSeq;
  applyCrossJurisdictionExecutionProgress(afterSub, subProgress);
  expect(afterSub.executionSourceAmount).toBe(600n);
  expect(afterSub.executionTargetAmount).toBe(600n);
  expect(getCrossJurisdictionRouteRemainingAmounts(afterSub)).toMatchObject({
    sourceRemaining: total - 1_525n,
    targetRemaining: total - 1_525n,
  });

  const afterSubMeta = buildCrossJurisdictionMarketOffer({ ...offer, crossJurisdiction: afterSub }, hub)!;
  expect(() => buildCrossJurisdictionFillInstruction(maker, route.orderId, orderId, afterSubMeta, {
    filledLots: total,
    weightedCost: total * 10_000n,
  })).toThrow('CROSS_J_EXECUTION_EXCEEDS_ROUTE');

  const stepped = planCrossJurisdictionFillInstruction(maker, route.orderId, orderId, afterSubMeta, {
    filledLots: 2_500n,
    weightedCost: 25_000_000n,
  });
  expect(stepped.subStepAbsorbed).toBe(false);
  expect(stepped.instruction).toMatchObject({ fillRatio: 3, fillSeq: 3, cancelRemainder: false });
});
