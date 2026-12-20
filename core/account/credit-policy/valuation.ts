import { getSwapPairOrientation } from '../../account/utils';
import {
  getBookOrder,
  getBookSideLevels,
  getSwapLotScaleForDecimals,
  ORDERBOOK_PRICE_SCALE,
  quoteAmountAtPriceForDecimals,
  type BookState,
  type OrderbookExtState,
} from '../../books/swap';
import type { JurisdictionConfig } from '../../protocol/config/jurisdiction-config';
import type { TokenUsdAnchor } from '../../jurisdiction/machine/config/usd-reference-rate';
import { entityTokenUsdAnchors } from '../../jurisdiction/machine/jurisdiction-runtime';
import { asTokenId } from '../../protocol/units';
import {
  DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS,
  USD_CREDIT_MINOR_DECIMALS,
  type AccountCreditorPolicyRecord,
  type AccountCreditorTokenValuation,
  type ObservedMarketQuoteBookRecord,
} from './types';

// Workers receive projected depth and reference tokens, never the whole Entity.
export type CreditState = {
  entityId: string;
  timestamp: number;
  config: { jurisdiction?: Pick<JurisdictionConfig, 'usdReferenceTokens'> };
  accountCreditPolicies?: Readonly<Record<string, AccountCreditorPolicyRecord>>;
  observedQuoteBooks?: Readonly<Record<string, ObservedMarketQuoteBookRecord>>;
  orderQuotePlacedAt?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  orderbookExt?: Pick<OrderbookExtState, 'pairDimensions' | 'books' | 'hubProfile'>;
  localReferenceTokenId?: number;
};

export const USD_CREDIT_MINOR_SCALE = 10n ** BigInt(USD_CREDIT_MINOR_DECIMALS);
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

// Token IDs are local to each Depository. Every canonical reference asset
// (USDC/WETH/USDT/TRX/SUN) is anchored in USD_REFERENCE_ASSET_TERMS, and
// `setAccountCreditPolicy` is exclusively signed by the creditor board.
export const validQuoteDecimals = (
  jurisdiction: CreditState['config']['jurisdiction'],
  pair: ReturnType<typeof getSwapPairOrientation>,
  baseDecimals: number,
  quoteDecimals: number,
): boolean => {
  const anchorOf = entityTokenUsdAnchors(jurisdiction);
  const matches = (id: number, decimals: number): boolean => {
    if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) return false;
    const anchor = anchorOf(asTokenId(id));
    return anchor.kind === 'unanchored' || anchor.decimals === decimals;
  };
  return matches(pair.baseTokenId, baseDecimals) && matches(pair.quoteTokenId, quoteDecimals);
};

const findUsdReferenceTokenId = (entityState: CreditState): number | null => {
  const anchorOf = entityTokenUsdAnchors(entityState.config.jurisdiction);
  const configuredRef = entityState.orderbookExt?.hubProfile?.referenceTokenId ?? entityState.localReferenceTokenId;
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
  entityState: CreditState,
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
  const side: 0 | 1 | null = tokenId === pair.baseTokenId
    ? 1
    : tokenId === pair.quoteTokenId && referenceTokenId === pair.baseTokenId
      ? 0
      : null;
  const dimensions = localBook ? entityState.orderbookExt?.pairDimensions.get(pair.pairId) : observedBook;
  if (side === null || !dimensions || !validQuoteDecimals(
    entityState.config.jurisdiction, pair, dimensions.baseTokenDecimals, dimensions.quoteTokenDecimals,
  )) {
    return { usdMinor: null, status: 'missing_quote', quoteUpdatedAt: null };
  }
  const orders = localBook
    ? readLocalBookOrders(localBook, entityState.orderQuotePlacedAt?.[pair.pairId], side)
    : observedBook ? readObservedBookOrders(observedBook, side) : null;
  if (!orders) return { usdMinor: null, status: 'missing_quote', quoteUpdatedAt: null };
  const debtorLower = counterpartyId.trim().toLowerCase();
  const { baseTokenDecimals: baseDecimals, quoteTokenDecimals: quoteDecimals } = dimensions;
  if (side === 1) {
    return walkOrdersForBaseToken(orders, debtorLower, amount, baseDecimals, entityState.timestamp, ageLimitMs);
  }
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
