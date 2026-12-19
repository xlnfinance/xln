import { getSwapPairOrientation, getTokenInfo } from '../../account/utils';
import {
  getBookOrder,
  getBookSideLevels,
  getSwapLotScaleForDecimals,
  ORDERBOOK_PRICE_SCALE,
  quoteAmountAtPriceForDecimals,
  type BookState,
} from '../../books/swap';
import type { EntityState } from '../../entity/types';
import type { TokenUsdAnchor } from '../../jurisdiction/machine/config/usd-reference-rate';
import { entityTokenUsdAnchors } from '../../jurisdiction/machine/jurisdiction-runtime';
import { asTokenId } from '../../protocol/units';
import {
  DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS,
  USD_CREDIT_MINOR_SCALE,
  type AccountCreditorTokenValuation,
  type ObservedMarketQuoteBookRecord,
} from './types';

const MAX_QUOTE_DEPTH_LEVELS = 64;

type NormalizedQuoteOrder = Readonly<{
  orderId: string;
  ownerId: string;
  priceTicks: bigint;
  qtyLots: bigint;
  placedAt: number | null;
}>;

export const ceilDiv = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) throw new Error('CREDIT_POLICY_DIV_BY_NON_POSITIVE');
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
};

const isUsdStableAnchor = (anchor: TokenUsdAnchor): anchor is Extract<TokenUsdAnchor, { kind: 'anchored' }> =>
  anchor.kind === 'anchored' && anchor.usdMicros === USD_CREDIT_MINOR_SCALE;

const resolveTokenDecimals = (
  entityState: EntityState,
  tokenId: number,
  pairId: string,
  pairRole: 'base' | 'quote',
): number => {
  const dimensions = entityState.orderbookExt?.pairDimensions.get(pairId);
  if (dimensions) {
    return pairRole === 'base' ? dimensions.baseTokenDecimals : dimensions.quoteTokenDecimals;
  }
  const observed = entityState.observedQuoteBooks?.[pairId];
  if (observed) {
    return pairRole === 'base' ? observed.baseTokenDecimals : observed.quoteTokenDecimals;
  }
  const anchor = entityTokenUsdAnchors(entityState.config.jurisdiction)(asTokenId(tokenId));
  if (anchor.kind === 'anchored') return anchor.decimals;
  return getTokenInfo(tokenId).decimals;
};

const findUsdReferenceTokenId = (entityState: EntityState): number | null => {
  const anchorOf = entityTokenUsdAnchors(entityState.config.jurisdiction);
  const configuredRef = entityState.orderbookExt?.hubProfile.referenceTokenId;
  if (configuredRef !== undefined && isUsdStableAnchor(anchorOf(asTokenId(configuredRef)))) {
    return configuredRef;
  }
  for (const row of entityState.config.jurisdiction?.usdReferenceTokens ?? []) {
    if (isUsdStableAnchor(anchorOf(asTokenId(row.tokenId)))) return row.tokenId;
  }
  return null;
};

const isDebtorOrder = (order: NormalizedQuoteOrder, debtorLower: string): boolean => {
  const owner = order.ownerId.trim().toLowerCase();
  if (!owner) return true;
  if (!debtorLower) return false;
  if (owner === debtorLower) return true;
  return order.orderId.trim().toLowerCase().startsWith(`${debtorLower}:`);
};

const isFreshOrder = (placedAt: number | null, nowTs: number, ageLimitMs: number): placedAt is number =>
  placedAt !== null &&
  Number.isSafeInteger(placedAt) &&
  placedAt > 0 &&
  placedAt <= nowTs &&
  nowTs - placedAt <= ageLimitMs;

const readLocalBookOrders = (
  book: BookState,
  pairPlacedAt: Readonly<Record<string, number>> | undefined,
  side: 0 | 1,
): NormalizedQuoteOrder[] => {
  const orders: NormalizedQuoteOrder[] = [];
  for (const level of getBookSideLevels(book, side, MAX_QUOTE_DEPTH_LEVELS)) {
    for (const orderId of level.orderIds) {
      const order = getBookOrder(book, orderId);
      if (!order) continue;
      orders.push({
        orderId: order.orderId,
        ownerId: order.ownerId,
        priceTicks: level.priceTicks,
        qtyLots: order.qtyLots,
        placedAt: pairPlacedAt?.[orderId] ?? null,
      });
    }
  }
  return orders;
};

const readObservedBookOrders = (
  record: ObservedMarketQuoteBookRecord,
  side: 0 | 1,
): NormalizedQuoteOrder[] => {
  const raw = side === 1 ? record.asks : record.bids;
  const parsed = raw.map(order => ({
    orderId: order.orderId,
    ownerId: order.ownerId,
    priceTicks: BigInt(order.priceTicks),
    qtyLots: BigInt(order.qtyLots),
    placedAt: order.placedAt > 0 ? order.placedAt : null,
  }));
  parsed.sort((left, right) => {
    if (left.priceTicks === right.priceTicks) return 0;
    return side === 1
      ? (left.priceTicks < right.priceTicks ? -1 : 1)
      : (left.priceTicks > right.priceTicks ? -1 : 1);
  });
  return parsed;
};

const walkOrdersForBaseToken = (
  orders: readonly NormalizedQuoteOrder[],
  debtorLower: string,
  amount: bigint,
  baseDecimals: number,
  nowTs: number,
  ageLimitMs: number,
): AccountCreditorTokenValuation => {
  const lotScale = getSwapLotScaleForDecimals(baseDecimals);
  let remaining = amount;
  let weighted = 0n;
  let consumedFresh = false;
  let sawStale = false;
  let oldestFresh: number | null = null;
  let staleAt: number | null = null;

  for (const order of orders) {
    if (remaining <= 0n) break;
    if (order.qtyLots <= 0n || order.priceTicks <= 0n || isDebtorOrder(order, debtorLower)) continue;
    if (!isFreshOrder(order.placedAt, nowTs, ageLimitMs)) {
      sawStale = true;
      staleAt = staleAt ?? order.placedAt;
      continue;
    }
    const available = order.qtyLots * lotScale;
    if (available <= 0n) continue;
    consumedFresh = true;
    oldestFresh = oldestFresh === null ? order.placedAt : Math.min(oldestFresh, order.placedAt);
    const take = remaining < available ? remaining : available;
    weighted += take * order.priceTicks;
    remaining -= take;
  }

  if (remaining > 0n) {
    if (sawStale) return { usdMinor: null, status: 'stale_quote', quoteUpdatedAt: staleAt };
    if (consumedFresh) return { usdMinor: null, status: 'insufficient_quote_depth', quoteUpdatedAt: oldestFresh };
    return { usdMinor: null, status: 'missing_quote', quoteUpdatedAt: null };
  }
  const scale = (10n ** BigInt(baseDecimals)) * ORDERBOOK_PRICE_SCALE;
  return {
    usdMinor: ceilDiv(weighted * USD_CREDIT_MINOR_SCALE, scale),
    status: 'quoted',
    quoteUpdatedAt: oldestFresh,
  };
};

const walkOrdersForQuoteToken = (
  orders: readonly NormalizedQuoteOrder[],
  debtorLower: string,
  amount: bigint,
  baseDecimals: number,
  quoteDecimals: number,
  nowTs: number,
  ageLimitMs: number,
): AccountCreditorTokenValuation => {
  const lotScale = getSwapLotScaleForDecimals(baseDecimals);
  const baseUnitScale = 10n ** BigInt(baseDecimals);
  const quoteUnitScale = 10n ** BigInt(quoteDecimals);
  let remaining = amount;
  let totalBaseOut = 0n;
  let consumedFresh = false;
  let sawStale = false;
  let oldestFresh: number | null = null;
  let staleAt: number | null = null;

  for (const order of orders) {
    if (remaining <= 0n) break;
    if (order.qtyLots <= 0n || order.priceTicks <= 0n || isDebtorOrder(order, debtorLower)) continue;
    if (!isFreshOrder(order.placedAt, nowTs, ageLimitMs)) {
      sawStale = true;
      staleAt = staleAt ?? order.placedAt;
      continue;
    }
    const availableBase = order.qtyLots * lotScale;
    const availableQuote = quoteAmountAtPriceForDecimals(
      baseDecimals,
      quoteDecimals,
      availableBase,
      order.priceTicks,
    );
    if (availableQuote <= 0n) continue;
    consumedFresh = true;
    oldestFresh = oldestFresh === null ? order.placedAt : Math.min(oldestFresh, order.placedAt);
    const takeQuote = remaining < availableQuote ? remaining : availableQuote;
    const baseOut = ceilDiv(
      takeQuote * baseUnitScale * ORDERBOOK_PRICE_SCALE,
      quoteUnitScale * order.priceTicks,
    );
    totalBaseOut += baseOut;
    remaining -= takeQuote;
  }

  if (remaining > 0n) {
    if (sawStale) return { usdMinor: null, status: 'stale_quote', quoteUpdatedAt: staleAt };
    if (consumedFresh) return { usdMinor: null, status: 'insufficient_quote_depth', quoteUpdatedAt: oldestFresh };
    return { usdMinor: null, status: 'missing_quote', quoteUpdatedAt: null };
  }
  return {
    usdMinor: ceilDiv(totalBaseOut * USD_CREDIT_MINOR_SCALE, baseUnitScale),
    status: 'quoted',
    quoteUpdatedAt: oldestFresh,
  };
};

export const valueOwnOrderbookTokenUsdMinor = (
  entityState: EntityState,
  tokenId: number,
  amount: bigint,
  maxQuoteAgeMs?: number,
  counterpartyId = '',
): AccountCreditorTokenValuation => {
  if (amount <= 0n) {
    return { usdMinor: 0n, status: 'unexposed', quoteUpdatedAt: null };
  }
  const anchor = entityTokenUsdAnchors(entityState.config.jurisdiction)(asTokenId(tokenId));
  if (isUsdStableAnchor(anchor)) {
    return {
      usdMinor: ceilDiv(amount * USD_CREDIT_MINOR_SCALE, 10n ** BigInt(anchor.decimals)),
      status: 'usd_anchor',
      quoteUpdatedAt: null,
    };
  }
  const ageLimitMs = maxQuoteAgeMs ?? DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS;
  if (!Number.isSafeInteger(ageLimitMs) || ageLimitMs <= 0) {
    return { usdMinor: null, status: 'stale_quote', quoteUpdatedAt: null };
  }
  const referenceTokenId = findUsdReferenceTokenId(entityState);
  if (referenceTokenId === null) {
    return { usdMinor: null, status: 'missing_quote', quoteUpdatedAt: null };
  }
  const pair = getSwapPairOrientation(tokenId, referenceTokenId);
  const localBook = entityState.orderbookExt?.books.get(pair.pairId);
  const observedBook = entityState.observedQuoteBooks?.[pair.pairId];
  if (!localBook && !observedBook) {
    return { usdMinor: null, status: 'missing_quote', quoteUpdatedAt: null };
  }
  const side: 0 | 1 | null = tokenId === pair.baseTokenId
    ? 1
    : tokenId === pair.quoteTokenId && referenceTokenId === pair.baseTokenId
      ? 0
      : null;
  if (side === null) {
    return { usdMinor: null, status: 'missing_quote', quoteUpdatedAt: null };
  }
  const orders = localBook
    ? readLocalBookOrders(localBook, entityState.orderQuotePlacedAt?.[pair.pairId], side)
    : readObservedBookOrders(observedBook!, side);
  const debtorLower = counterpartyId.trim().toLowerCase();
  const baseDecimals = resolveTokenDecimals(entityState, pair.baseTokenId, pair.pairId, 'base');
  if (side === 1) {
    return walkOrdersForBaseToken(orders, debtorLower, amount, baseDecimals, entityState.timestamp, ageLimitMs);
  }
  const quoteDecimals = resolveTokenDecimals(entityState, pair.quoteTokenId, pair.pairId, 'quote');
  return walkOrdersForQuoteToken(
    orders,
    debtorLower,
    amount,
    baseDecimals,
    quoteDecimals,
    entityState.timestamp,
    ageLimitMs,
  );
};
