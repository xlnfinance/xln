import { deriveSameOrderbookPriceBandBounds, resolveOrderbookPriceReference } from '../../../../../books/swap/price-band';
import { haltRuntimeFailure } from '../../../../../protocol/errors/failure-taxonomy';

import { LIMITS, SWAP_CONSTANTS } from '../../../../../config/constants';
import {
  baseAmountFromLotsForDecimals,
  canonicalPair,
  createBook,
  deriveSide,
  getBookOrder,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapLotScaleForDecimals,
  getSwapPairDimensions,
  MAX_ORDERBOOK_QTY_LOTS,
  quoteAmountAtPriceForDecimals,
  quoteAmountFromWeightedLotsForDecimals,
  type BookEvent,
  type BookState,
} from '../../../../../books/swap';
import {
  getSwapPairPolicyForDimensions,
  getTokenInfo,
  hasSwapPairPolicyForDimensions,
  type SwapPairPolicy,
} from '../../../../../account/utils';
import {
  buildSwapResolveDataFromOrderbookFill,
  isWorkingOrderbookOffer,
  type CrossJurisdictionWorkingOrderbookOffer,
  type NormalizedOrderbookOffer,
  type SameJurisdictionWorkingOrderbookOffer,
  type WorkingOrderbookOffer,
  swapKey,
} from '../../../../../books/swap/swap-execution';
import {
  assertSwapNetAuthorization,
  deriveSwapFillPolicyFee,
} from '../../../../../account/swap/swap-net-authorization';
import {
  buildCrossJurisdictionMarketOffer,
  crossJurisdictionBookAdmissionKeyFor,
  getCrossJurisdictionRouteRemainingAmounts,
  type CrossMarketOffer,
} from '../../../../../extensions/cross-j/orderbook';
import type { AccountTx } from '../../../../../types/account';
import type { EntityCandidateEffect, EntityState } from '../../../../types';
import { normalizeSwapOfferForOrderbook } from '../../../../../books/swap/swap-execution';
import { resolveStoredOfferEntityRefs } from './offers';
import type { SwapResolveEnqueueData } from './queue';

export type OrderbookProcessOptions = {
  tokenRegistry: readonly Readonly<{ tokenId: number; decimals: number }>[];
  candidateEffects?: EntityCandidateEffect[];
  resumeSamePairIds?: readonly string[];
  stagedAccountTxs?: (accountId: string) => readonly AccountTx[];
};

type NamespacedOrderRef = {
  accountId: string;
  offerId: string;
};

type SameTradeFillAggregate = {
  filledLots: bigint;
  originalLots: bigint;
  weightedCost: bigint;
};

type CrossTradeFillAggregate = {
  filledLots: bigint;
  weightedCost: bigint;
};

type SameFillResolvePlan = {
  accountId: string;
  offerId: string;
  fillPct: string;
  cancelRemainder: boolean;
  resolveEnqueueData: SwapResolveEnqueueData;
};

type SameFillResolveInput = {
  accountId: string;
  offerId: string;
  namespacedOrderId: string;
  fill: SameTradeFillAggregate;
  currentNamespacedOrderId: string;
  offer: NormalizedOrderbookOffer;
  book: BookState;
  bookKey: string;
  resolveComment?: string;
  takerFeeBps: number;
};

type SameOrderbookMaterialization = {
  pairId: string;
  base: number;
  quote: number;
  baseTokenDecimals: number;
  quoteTokenDecimals: number;
  side: 0 | 1;
  baseAmount: bigint;
  quoteAmount: bigint;
  priceTicks: bigint;
  qtyLots: bigint;
  makerId: string;
  namespacedOrderId: string;
  pairPolicy: SwapPairPolicy;
  hasExplicitPairPolicy: boolean;
  bucketWidthTicks: number;
};

type SameOrderbookMaterializationResult =
  { kind: 'ok'; order: SameOrderbookMaterialization } | { kind: 'reject'; reason: string; message: string };

type SameOrderbookPriceBandDecision = {
  rejectReason?: string;
  rejectMessage?: string;
  warnMessage?: string;
};

const offerIdForDiagnostic = (offer: unknown): string => {
  if (typeof offer !== 'object' || offer === null) return '';
  return String(Reflect.get(offer, 'offerId') ?? '');
};

export const splitWorkingOrderbookOffers = (
  offers: readonly WorkingOrderbookOffer[],
): {
  sameAccountSwapOffers: SameJurisdictionWorkingOrderbookOffer[];
  crossJurisdictionSwapOffers: CrossJurisdictionWorkingOrderbookOffer[];
} => {
  const sameAccountSwapOffers: SameJurisdictionWorkingOrderbookOffer[] = [];
  const crossJurisdictionSwapOffers: CrossJurisdictionWorkingOrderbookOffer[] = [];

  for (const offer of offers) {
    if (!isWorkingOrderbookOffer(offer)) {
      throw haltRuntimeFailure(
        'ORDERBOOK_UNADMITTED_OFFER',
        `ORDERBOOK_UNADMITTED_OFFER: offer=${offerIdForDiagnostic(offer)}`,
      );
    }
    if (offer.orderbookKind === 'same-jurisdiction') {
      sameAccountSwapOffers.push(offer);
      continue;
    }
    if (offer.orderbookKind === 'cross-jurisdiction') {
      crossJurisdictionSwapOffers.push(offer);
      continue;
    }
    throw haltRuntimeFailure(
      'ORDERBOOK_UNADMITTED_OFFER',
      `ORDERBOOK_UNADMITTED_OFFER: offer=${offerIdForDiagnostic(offer)}`,
    );
  }

  return { sameAccountSwapOffers, crossJurisdictionSwapOffers };
};

export const parseNamespacedOrderId = (namespacedOrderId: string, errorCode: string): NamespacedOrderRef => {
  const lastColon = namespacedOrderId.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === namespacedOrderId.length - 1) {
    throw new Error(`${errorCode}: order=${namespacedOrderId}`);
  }
  return {
    accountId: namespacedOrderId.slice(0, lastColon),
    offerId: namespacedOrderId.slice(lastColon + 1),
  };
};

export const createEmptyPairBook = (bucketWidthTicks: number): BookState =>
  createBook({
    bucketWidthTicks: BigInt(Math.max(1, bucketWidthTicks)),
    maxOrders: LIMITS.MAX_ORDERBOOK_ORDERS_PER_PAIR,
    stpPolicy: 1,
  });

const deriveSameOrderbookAmounts = (
  offer: SameJurisdictionWorkingOrderbookOffer,
  base: number,
  quote: number,
): { baseAmount: bigint; quoteAmount: bigint } | SameOrderbookMaterializationResult => {
  if (offer.giveTokenId === base && offer.wantTokenId === quote) {
    return { baseAmount: offer.giveAmount, quoteAmount: offer.wantAmount };
  }
  if (offer.giveTokenId === quote && offer.wantTokenId === base) {
    return { baseAmount: offer.wantAmount, quoteAmount: offer.giveAmount };
  }
  return {
    kind: 'reject',
    reason: 'invalid-direction',
    message:
      `ORDERBOOK_REJECT: invalid token direction offer=${offer.offerId} give=${offer.giveTokenId} ` +
      `want=${offer.wantTokenId} base=${base} quote=${quote}`,
  };
};

export const deriveSameOrderbookMaterialization = (
  offer: SameJurisdictionWorkingOrderbookOffer,
  minTradeSize: bigint,
  anchoredTokenIds: ReadonlySet<number>,
): SameOrderbookMaterializationResult => {
  const { pairId, base, quote } = canonicalPair(offer.giveTokenId, offer.wantTokenId);
  const side = deriveSide(offer.giveTokenId, offer.wantTokenId);
  const amounts = deriveSameOrderbookAmounts(offer, base, quote);
  if ('kind' in amounts) return amounts;
  const { baseAmount, quoteAmount } = amounts;
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(side, offer);
  const pairPolicy = getSwapPairPolicyForDimensions(base, quote, baseTokenDecimals, quoteTokenDecimals);
  // INVARIANT: the built-in policy mid bounds prices only when both legs are
  // anchored. Matching ids and decimals alone would hold an unrelated pair,
  // listed later in the same slots, to the catalog pair's price.
  const hasExplicitPairPolicy = anchoredTokenIds.has(base) && anchoredTokenIds.has(quote) &&
    hasSwapPairPolicyForDimensions(base, quote, baseTokenDecimals, quoteTokenDecimals);
  const bucketWidthTicks = Math.max(1, pairPolicy.bookBucketWidthTicks);
  const lotScale = getSwapLotScaleForDecimals(baseTokenDecimals);
  if (baseAmount <= 0n || quoteAmount <= 0n) {
    return {
      kind: 'reject',
      reason: 'zero-amount',
      message: `ORDERBOOK_REJECT: zero amount offer=${offer.offerId} base=${baseAmount} quote=${quoteAmount}`,
    };
  }

  if (minTradeSize > 0n && quoteAmount < minTradeSize) {
    return {
      kind: 'reject',
      reason: `below-minTradeSize:${quoteAmount.toString()}`,
      message:
        `ORDERBOOK_REJECT: below minTradeSize=${minTradeSize.toString()} ` +
        `quote=${quoteAmount.toString()} offer=${offer.offerId}`,
    };
  }

  if (baseAmount % lotScale !== 0n) {
    return {
      kind: 'reject',
      reason: `lot-misaligned:${baseAmount.toString()}`,
      message: `ORDERBOOK_REJECT: base amount not aligned to lot scale offer=${offer.offerId} amount=${baseAmount}`,
    };
  }

  const priceTicks = offer.priceTicks;
  const qtyLots = baseAmount / lotScale;
  const exactQuoteLots = getSwapExactQuoteLotMultipleAtPriceForDimensions(
    baseTokenDecimals,
    quoteTokenDecimals,
    priceTicks,
  );
  if (qtyLots % exactQuoteLots !== 0n) {
    return {
      kind: 'reject',
      reason: `quote-lot-misaligned:${qtyLots.toString()}:${exactQuoteLots.toString()}`,
      message: `ORDERBOOK_REJECT: quote amount is not integral offer=${offer.offerId} qty=${qtyLots} multiple=${exactQuoteLots}`,
    };
  }
  if (qtyLots === 0n || qtyLots > MAX_ORDERBOOK_QTY_LOTS || priceTicks <= 0n) {
    return {
      kind: 'reject',
      reason: `invalid-order:${qtyLots.toString()}:${priceTicks.toString()}`,
      message: `ORDERBOOK_REJECT: invalid order offer=${offer.offerId} qty=${qtyLots} price=${priceTicks}`,
    };
  }

  return {
    kind: 'ok',
    order: {
      pairId,
      base,
      quote,
      baseTokenDecimals,
      quoteTokenDecimals,
      side,
      baseAmount,
      quoteAmount,
      priceTicks,
      qtyLots,
      makerId: offer.makerIsLeft ? offer.fromEntity : offer.toEntity,
      namespacedOrderId: swapKey(offer.accountId, offer.offerId),
      pairPolicy,
      hasExplicitPairPolicy,
      bucketWidthTicks,
    },
  };
};

export const evaluateSameOrderbookPriceBand = (input: {
  priceTicks: bigint;
  side: 0 | 1;
  bestBid: bigint | null;
  bestAsk: bigint | null;
  pairPolicy: SwapPairPolicy;
  hasExplicitPairPolicy: boolean;
}): SameOrderbookPriceBandDecision => {
  const rejectBps = SWAP_CONSTANTS.PRICE_REJECT_BPS;
  const warnBps = SWAP_CONSTANTS.PRICE_WARN_BPS;
  const bpsBase = SWAP_CONSTANTS.BPS_BASE;
  const { anchor, label } = resolvePairBandReference(
    input.pairPolicy,
    input.hasExplicitPairPolicy,
    input.bestBid,
    input.bestAsk,
  );

  if (anchor !== null) {
    const { minAllowed, maxAllowed } = deriveSameOrderbookPriceBandBounds(anchor);
    if (input.priceTicks < minAllowed || input.priceTicks > maxAllowed) {
      return {
        rejectReason: `outside-anchor-band:${input.priceTicks.toString()}`,
        rejectMessage:
          `ORDERBOOK_REJECT: price ${input.priceTicks.toString()} is outside +/-${rejectBps / 100}% band ` +
          `around ${label} ${anchor.toString()} (bestBid=${String(input.bestBid)} bestAsk=${String(input.bestAsk)})`,
      };
    }
  }

  if (input.side === 0 && input.bestAsk !== null) {
    const warnAbove = input.bestAsk + (input.bestAsk * BigInt(warnBps)) / BigInt(bpsBase);
    if (input.priceTicks > warnAbove) {
      return {
        warnMessage:
          `ORDERBOOK_WARN: BUY price ${input.priceTicks.toString()} is ${warnBps / 100}%+ ` +
          `above best ask ${input.bestAsk.toString()} - allowing match/rest`,
      };
    }
  }

  if (input.side === 1 && input.bestBid !== null) {
    const warnBelow = input.bestBid - (input.bestBid * BigInt(warnBps)) / BigInt(bpsBase);
    if (input.priceTicks < warnBelow) {
      return {
        warnMessage:
          `ORDERBOOK_WARN: SELL price ${input.priceTicks.toString()} is ${warnBps / 100}%+ ` +
          `below best bid ${input.bestBid.toString()} - allowing match/rest`,
      };
    }
  }

  return {};
};

export const buildCrossMarketOfferFromBookOrder = (
  state: Pick<EntityState, 'entityId' | 'accounts' | 'crossJurisdictionBookAdmissions'>,
  namespacedOrderId: string,
): CrossMarketOffer | null => {
  const { accountId, offerId } = parseNamespacedOrderId(namespacedOrderId, 'ORDERBOOK_CROSS_J_MALFORMED_BOOK_ORDER');
  const account = state.accounts.get(accountId);
  const offer = account?.state.swapOffers?.get(offerId);
  const admission = state.crossJurisdictionBookAdmissions?.get(
    crossJurisdictionBookAdmissionKeyFor(accountId, offerId),
  );
  if (account && offer?.crossJurisdiction) {
    const entityRefs = resolveStoredOfferEntityRefs(account.state);
    // The Account offer carries the route as opened; fill progress is
    // Hub-internal and lives on the admitted route. The book row must be
    // validated against the progressed remainder, never the frozen opening.
    const progressedRoute = admission?.route ?? offer.crossJurisdiction;
    return buildCrossJurisdictionMarketOffer(
      normalizeSwapOfferForOrderbook(
        {
          offerId,
          makerIsLeft: offer.makerIsLeft,
          fromEntity: entityRefs.fromEntity,
          toEntity: entityRefs.toEntity,
          createdHeight: offer.createdHeight,
          giveTokenId: offer.giveTokenId,
          giveTokenDecimals: offer.giveTokenDecimals,
          giveAmount: offer.giveAmount,
          wantTokenId: offer.wantTokenId,
          wantTokenDecimals: offer.wantTokenDecimals,
          wantAmount: offer.wantAmount,
          maxFee: offer.maxFee,
          minNetReceive: offer.minNetReceive,
          priceTicks: offer.priceTicks,
          timeInForce: offer.timeInForce,
          crossJurisdiction: progressedRoute,
        },
        accountId,
      ),
      state.entityId,
    );
  }

  if (!admission || admission.status !== 'admitted') return null;

  const remaining = getCrossJurisdictionRouteRemainingAmounts(admission.route);
  return buildCrossJurisdictionMarketOffer(
    normalizeSwapOfferForOrderbook(
      {
        offerId,
        makerIsLeft: true,
        fromEntity: admission.route.source.entityId,
        toEntity: admission.route.source.counterpartyEntityId,
        createdHeight: 0,
        giveTokenId: Number(admission.route.source.tokenId),
        giveTokenDecimals: getTokenInfo(Number(admission.route.source.tokenId)).decimals,
        giveAmount: remaining.sourceRemaining,
        wantTokenId: Number(admission.route.target.tokenId),
        wantTokenDecimals: getTokenInfo(Number(admission.route.target.tokenId)).decimals,
        wantAmount: remaining.targetRemaining,
        maxFee: 0n,
        minNetReceive: remaining.targetRemaining,
        ...(admission.route.priceTicks !== undefined ? { priceTicks: BigInt(admission.route.priceTicks) } : {}),
        crossJurisdiction: admission.route,
      },
      accountId,
    ),
    state.entityId,
  );
};

export const resolvePairBandReference = (
  pairPolicy: SwapPairPolicy,
  hasExplicitPairPolicy: boolean,
  bestBid: bigint | null,
  bestAsk: bigint | null,
): { anchor: bigint | null; label: string } => {
  if (bestBid !== null && bestAsk !== null) {
    return resolveOrderbookPriceReference(bestBid, bestAsk);
  }
  if (hasExplicitPairPolicy) {
    return { anchor: pairPolicy.mmMidPriceTicks, label: 'policyMid' };
  }
  return resolveOrderbookPriceReference(bestBid, bestAsk);
};

export const rejectEventsForOrder = (
  events: readonly BookEvent[],
  orderId: string,
): Extract<BookEvent, { type: 'REJECT' }>[] =>
  events.filter(
    (event): event is Extract<BookEvent, { type: 'REJECT' }> => event.type === 'REJECT' && event.orderId === orderId,
  );

export const collectTradeEvents = (events: readonly BookEvent[]): Extract<BookEvent, { type: 'TRADE' }>[] =>
  events.filter((event): event is Extract<BookEvent, { type: 'TRADE' }> => event.type === 'TRADE');

export const aggregateCrossTradeFills = (
  events: readonly Extract<BookEvent, { type: 'TRADE' }>[],
): Map<string, CrossTradeFillAggregate> => {
  const fillsPerOrder = new Map<string, CrossTradeFillAggregate>();
  for (const event of events) {
    const tradeCost = event.price * event.qty;
    for (const orderId of [event.makerOrderId, event.takerOrderId]) {
      const entry = fillsPerOrder.get(orderId);
      if (entry) {
        entry.filledLots += event.qty;
        entry.weightedCost += tradeCost;
      } else {
        fillsPerOrder.set(orderId, { filledLots: event.qty, weightedCost: tradeCost });
      }
    }
  }
  return fillsPerOrder;
};

export const aggregateSameTradeFills = (
  events: readonly Extract<BookEvent, { type: 'TRADE' }>[],
): Map<string, SameTradeFillAggregate> => {
  const fillsPerOrder = new Map<string, SameTradeFillAggregate>();
  for (const event of events) {
    const tradeCost = event.price * event.qty;

    const makerEntry = fillsPerOrder.get(event.makerOrderId);
    if (!makerEntry) {
      fillsPerOrder.set(event.makerOrderId, {
        filledLots: event.qty,
        originalLots: event.makerQtyBefore,
        weightedCost: tradeCost,
      });
    } else {
      makerEntry.filledLots += event.qty;
      makerEntry.weightedCost += tradeCost;
    }

    const takerEntry = fillsPerOrder.get(event.takerOrderId);
    if (!takerEntry) {
      fillsPerOrder.set(event.takerOrderId, {
        filledLots: event.qty,
        originalLots: event.takerQtyTotal,
        weightedCost: tradeCost,
      });
    } else {
      takerEntry.filledLots += event.qty;
      takerEntry.weightedCost += tradeCost;
    }
  }
  return fillsPerOrder;
};

export const extractOfferIdForLog = (namespacedId: string): string => {
  const lastColon = namespacedId.lastIndexOf(':');
  return lastColon >= 0 ? namespacedId.slice(lastColon + 1) : namespacedId;
};

/** The book and the Account must describe one remainder, or this Hub would sell what the maker no longer offers. */
const assertFillMatchesOffer = (input: SameFillResolveInput, limitPriceTicks: bigint): void => {
  const { offer, fill } = input;
  const givesBase = deriveSide(offer.giveTokenId, offer.wantTokenId) === 1;
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(givesBase ? 1 : 0, offer);
  const base = baseAmountFromLotsForDecimals(baseTokenDecimals, fill.originalLots);
  const quote = quoteAmountAtPriceForDecimals(baseTokenDecimals, quoteTokenDecimals, base, limitPriceTicks);
  if (
    offer.priceTicks !== limitPriceTicks ||
    offer.giveAmount !== (givesBase ? base : quote) ||
    offer.wantAmount !== (givesBase ? quote : base)
  ) {
    throw haltRuntimeFailure(
      'ORDERBOOK_FILL_TERMS_MISMATCH',
      `ORDERBOOK_FILL_TERMS_MISMATCH: order=${input.namespacedOrderId} pair=${input.bookKey} ` +
        `price=${limitPriceTicks}/${offer.priceTicks} base=${base} quote=${quote} ` +
        `give=${offer.giveAmount} want=${offer.wantAmount}`,
    );
  }
};

export const buildSameFillResolvePlan = (input: SameFillResolveInput): SameFillResolvePlan => {
  const { offer } = input;
  const { filledLots, weightedCost } = input.fill;
  const isCurrentTakerOrder = input.namespacedOrderId === input.currentNamespacedOrderId;
  if (filledLots <= 0n || weightedCost <= 0n) {
    throw haltRuntimeFailure(
      'ORDERBOOK_FILL_LOOKUP_FAILED',
      `ORDERBOOK_FILL_LOOKUP_FAILED: invalid fill aggregate weightedCost=${weightedCost} filledLots=${filledLots}`,
    );
  }
  if (!isCurrentTakerOrder && weightedCost % filledLots !== 0n) {
    throw haltRuntimeFailure(
      'ORDERBOOK_FILL_LOOKUP_FAILED',
      `ORDERBOOK_FILL_LOOKUP_FAILED: non-integral resting price weightedCost=${weightedCost} filledLots=${filledLots}`,
    );
  }
  // A maker trades at its own limit. A taker may trade at several better prices.
  assertFillMatchesOffer(input, isCurrentTakerOrder ? offer.priceTicks : weightedCost / filledLots);

  const side = deriveSide(offer.giveTokenId, offer.wantTokenId);
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(side, offer);
  const cancelRemainder = getBookOrder(input.book, input.namespacedOrderId) === null;
  const resolveEnqueueData: SwapResolveEnqueueData = {
    ...buildSwapResolveDataFromOrderbookFill(
      offer,
      baseAmountFromLotsForDecimals(baseTokenDecimals, filledLots),
      quoteAmountFromWeightedLotsForDecimals(baseTokenDecimals, quoteTokenDecimals, weightedCost),
      cancelRemainder,
    ),
    ...(isCurrentTakerOrder && input.resolveComment ? { comment: input.resolveComment } : {}),
  };
  const { giveAmount, wantAmount } = resolveEnqueueData;
  if (isCurrentTakerOrder) {
    // The policy fee consumes the same signed progress as authorization. Computing
    // it from raw improved output would exceed the taker's limit-derived fee budget;
    // recomputing bps per partial fill would also introduce a second rounding path.
    resolveEnqueueData.feeAmount = deriveSwapFillPolicyFee(
      offer, giveAmount, wantAmount, input.takerFeeBps, cancelRemainder,
    );
  }
  assertSwapNetAuthorization(offer, giveAmount, wantAmount, resolveEnqueueData.feeAmount, cancelRemainder);

  return {
    accountId: input.accountId,
    offerId: input.offerId,
    fillPct: (Number((giveAmount * 1_000n) / offer.giveAmount) / 10).toFixed(1),
    cancelRemainder,
    resolveEnqueueData,
  };
};
