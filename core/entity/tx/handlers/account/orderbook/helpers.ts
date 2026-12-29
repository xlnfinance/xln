import { normalizeEntityRef } from '../../../../../support/boundary-guards';
import { deriveSameOrderbookPriceBandBounds, resolveOrderbookPriceReference } from '../../../../../books/swap/price-band';
import { halt } from '../../../processing/failures';

import { LIMITS, SWAP_CONSTANTS } from '../../../../../config/constants';
import {
  baseAmountFromLotsForDecimals,
  canonicalPair,
  createBook,
  crossJurisdictionExecutableQtyLotsForDimensions,
  deriveSide,
  forkBookState,
  getBookOrder,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapLotScaleForDecimals,
  getSwapPairDimensions,
  MAX_ORDERBOOK_QTY_LOTS,
  quoteAmountAtPriceForDecimals,
  quoteAmountFromWeightedLotsForDecimals,
  type BookEvent,
  type BookState,
  type OrderbookExtState,
} from '../../../../../books/swap';
import {
  getSwapPairPolicyForDimensions,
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
  crossJurisdictionRouteOffer,
  type CrossMarketOffer,
} from '../../../../../extensions/cross-j/orderbook';
import type { AccountTx } from '../../../../../types/account';
import type { EntityState } from '../../../../types';
import { normalizeSwapOfferForOrderbook } from '../../../../../books/swap/swap-execution';
import type { SwapResolveEnqueueData } from './queue';

export type OrderbookProcessOptions = {
  tokenRegistry: readonly Readonly<{ tokenId: number; decimals: number }>[];
  resumeSamePairIds?: readonly string[];
  stagedAccountTxs?: (accountId: string) => readonly AccountTx[];
};

type TradeFill = {
  filledLots: bigint;
  originalLots: bigint;
  weightedCost: bigint;
};

type SameFillResolveInput = {
  namespacedOrderId: string;
  fill: TradeFill;
  currentNamespacedOrderId: string;
  offer: NormalizedOrderbookOffer;
  book: BookState;
  bookKey: string;
  resolveComment?: string;
  takerFeeBps: number;
};

/** The book as this pass has changed it, else a fork of the committed one. */
export const workingBook = (
  changed: ReadonlyMap<string, BookState>,
  { books }: Pick<OrderbookExtState, 'books'>,
  bookKey: string,
): BookState | undefined => {
  const working = changed.get(bookKey);
  if (working) return working;
  const committed = books.get(bookKey);
  return committed && forkBookState(committed);
};

/** What the book needs of an offer that passed the entry gates. */
export type SameOrderTerms = {
  bookKey: string;
  baseTokenDecimals: number;
  quoteTokenDecimals: number;
  side: 0 | 1;
  priceTicks: bigint;
  qtyLots: bigint;
  makerId: string;
  namespacedOrderId: string;
  pairPolicy: SwapPairPolicy;
  hasExplicitPairPolicy: boolean;
  bucketWidthTicks: number;
};

type SameOrderbookMaterializationResult =
  { kind: 'ok'; order: SameOrderTerms } | { kind: 'reject'; reason: string; message: string };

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
      throw halt('ORDERBOOK_UNADMITTED_OFFER', ` offer=${offerIdForDiagnostic(offer)}`);
    }
    if (offer.orderbookKind === 'same-jurisdiction') sameAccountSwapOffers.push(offer);
    else crossJurisdictionSwapOffers.push(offer);
  }

  return { sameAccountSwapOffers, crossJurisdictionSwapOffers };
};

export const parseNamespacedOrderId = (namespacedOrderId: string, errorCode: string): { accountId: string; offerId: string } => {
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

/** The size of the book row that stands for the open remainder of a cross-chain order. */
export const crossMarketOfferLots = ({ side, offer, baseAmount, quoteAmount, priceTicks }: CrossMarketOffer): bigint => {
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(side, offer);
  return crossJurisdictionExecutableQtyLotsForDimensions(
    baseTokenDecimals, quoteTokenDecimals, baseAmount, quoteAmount, priceTicks,
  );
};

export const deriveSameOrderbookMaterialization = (
  offer: SameJurisdictionWorkingOrderbookOffer,
  minTradeSize: bigint,
  anchoredTokenIds: ReadonlySet<number>,
): SameOrderbookMaterializationResult => {
  const { pairId, base, quote } = canonicalPair(offer.giveTokenId, offer.wantTokenId);
  const side = deriveSide(offer.giveTokenId, offer.wantTokenId);
  const [baseAmount, quoteAmount] = side === 1
    ? [offer.giveAmount, offer.wantAmount]
    : [offer.wantAmount, offer.giveAmount];
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(side, offer);
  const reject = (reason: string, message: string): SameOrderbookMaterializationResult =>
    ({ kind: 'reject', reason, message: `ORDERBOOK_REJECT: ${message}` });
  const pairPolicy = getSwapPairPolicyForDimensions(base, quote, baseTokenDecimals, quoteTokenDecimals);
  // INVARIANT: the built-in policy mid bounds prices only when both legs are
  // anchored. Matching ids and decimals alone would hold an unrelated pair,
  // listed later in the same slots, to the catalog pair's price.
  const hasExplicitPairPolicy = anchoredTokenIds.has(base) && anchoredTokenIds.has(quote) &&
    hasSwapPairPolicyForDimensions(base, quote, baseTokenDecimals, quoteTokenDecimals);
  const bucketWidthTicks = Math.max(1, pairPolicy.bookBucketWidthTicks);
  const lotScale = getSwapLotScaleForDecimals(baseTokenDecimals);
  if (baseAmount <= 0n || quoteAmount <= 0n) {
    return reject('zero-amount', `zero amount offer=${offer.offerId} base=${baseAmount} quote=${quoteAmount}`);
  }

  const effectiveMinTradeSize = minTradeSize >= 10n ** 15n && quoteTokenDecimals < 18
    ? minTradeSize / 10n ** BigInt(18 - quoteTokenDecimals)
    : minTradeSize;
  if (effectiveMinTradeSize > 0n && quoteAmount < effectiveMinTradeSize) {
    return reject(
      `below-minTradeSize:${quoteAmount}`,
      `below minTradeSize=${effectiveMinTradeSize} quote=${quoteAmount} offer=${offer.offerId}`,
    );
  }

  if (baseAmount % lotScale !== 0n) {
    return reject(
      `lot-misaligned:${baseAmount}`,
      `base amount not aligned to lot scale offer=${offer.offerId} amount=${baseAmount}`,
    );
  }

  const priceTicks = offer.priceTicks;
  const qtyLots = baseAmount / lotScale;
  if (qtyLots === 0n || qtyLots > MAX_ORDERBOOK_QTY_LOTS || priceTicks <= 0n) {
    return reject(
      `invalid-order:${qtyLots}:${priceTicks}`,
      `invalid order offer=${offer.offerId} qty=${qtyLots} price=${priceTicks}`,
    );
  }
  const exactQuoteLots = getSwapExactQuoteLotMultipleAtPriceForDimensions(
    baseTokenDecimals,
    quoteTokenDecimals,
    priceTicks,
  );
  if (qtyLots % exactQuoteLots !== 0n) {
    return reject(
      `quote-lot-misaligned:${qtyLots}:${exactQuoteLots}`,
      `quote amount is not integral offer=${offer.offerId} qty=${qtyLots} multiple=${exactQuoteLots}`,
    );
  }

  return {
    kind: 'ok',
    order: {
      bookKey: pairId,
      baseTokenDecimals,
      quoteTokenDecimals,
      side,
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
        rejectReason: `outside-anchor-band:${input.priceTicks}`,
        rejectMessage:
          `ORDERBOOK_REJECT: price ${input.priceTicks} is outside +/-${rejectBps / 100}% band ` +
          `around ${label} ${anchor} (bestBid=${String(input.bestBid)} bestAsk=${String(input.bestAsk)})`,
      };
    }
  }

  if (input.side === 0 && input.bestAsk !== null) {
    const warnAbove = input.bestAsk + (input.bestAsk * BigInt(warnBps)) / BigInt(bpsBase);
    if (input.priceTicks > warnAbove) {
      return {
        warnMessage:
          `ORDERBOOK_WARN: BUY price ${input.priceTicks} is ${warnBps / 100}%+ ` +
          `above best ask ${input.bestAsk} - allowing match/rest`,
      };
    }
  }

  if (input.side === 1 && input.bestBid !== null) {
    const warnBelow = input.bestBid - (input.bestBid * BigInt(warnBps)) / BigInt(bpsBase);
    if (input.priceTicks < warnBelow) {
      return {
        warnMessage:
          `ORDERBOOK_WARN: SELL price ${input.priceTicks} is ${warnBps / 100}%+ ` +
          `below best bid ${input.bestBid} - allowing match/rest`,
      };
    }
  }

  return {};
};

export const buildCrossMarketOfferFromBookOrder = (
  state: Pick<EntityState, 'entityId' | 'crossJurisdictionSwaps'>,
  namespacedOrderId: string,
): CrossMarketOffer | null => {
  const { accountId, offerId } = parseNamespacedOrderId(namespacedOrderId, 'ORDERBOOK_CROSS_J_MALFORMED_BOOK_ORDER');
  const route = state.crossJurisdictionSwaps?.get(offerId);
  if (!route || normalizeEntityRef(route.source.entityId) !== normalizeEntityRef(accountId)) return null;
  return buildCrossJurisdictionMarketOffer(
    normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), accountId),
    state.entityId,
  );
};

export const resolvePairBandReference = (
  pairPolicy: SwapPairPolicy,
  hasExplicitPairPolicy: boolean,
  bestBid: bigint | null,
  bestAsk: bigint | null,
): { anchor: bigint | null; label: string } => {
  if ((bestBid === null || bestAsk === null) && hasExplicitPairPolicy) {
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

/** What every order traded, in the order of its first trade. */
export const aggregateTradeFills = (
  events: readonly Extract<BookEvent, { type: 'TRADE' }>[],
): Map<string, TradeFill> => {
  const fills = new Map<string, TradeFill>();
  for (const event of events) {
    const weightedCost = event.price * event.qty;
    for (const [orderId, originalLots] of [
      [event.makerOrderId, event.makerQtyBefore],
      [event.takerOrderId, event.takerQtyTotal],
    ] as const) {
      const fill = fills.get(orderId);
      if (fill) {
        fill.filledLots += event.qty;
        fill.weightedCost += weightedCost;
      } else {
        fills.set(orderId, { filledLots: event.qty, originalLots, weightedCost });
      }
    }
  }
  return fills;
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
    throw halt(
      'ORDERBOOK_FILL_TERMS_MISMATCH',
      ` order=${input.namespacedOrderId} pair=${input.bookKey} price=${limitPriceTicks}/${offer.priceTicks}`
      + ` base=${base} quote=${quote} give=${offer.giveAmount} want=${offer.wantAmount}`,
    );
  }
};

export const buildSameFillResolvePlan = (input: SameFillResolveInput) => {
  const { offer, fill: { filledLots, weightedCost } } = input;
  const isCurrentTakerOrder = input.namespacedOrderId === input.currentNamespacedOrderId;
  if (filledLots <= 0n || weightedCost <= 0n) {
    throw halt('ORDERBOOK_FILL_LOOKUP_FAILED', ` invalid fill aggregate weightedCost=${weightedCost} filledLots=${filledLots}`);
  }
  if (!isCurrentTakerOrder && weightedCost % filledLots !== 0n) {
    throw halt('ORDERBOOK_FILL_LOOKUP_FAILED', ` non-integral resting price weightedCost=${weightedCost} filledLots=${filledLots}`);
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

  const tenths = (giveAmount * 1_000n) / offer.giveAmount;
  return {
    fillPct: `${tenths / 10n}.${tenths % 10n}`,
    cancelRemainder,
    resolveEnqueueData,
  };
};
