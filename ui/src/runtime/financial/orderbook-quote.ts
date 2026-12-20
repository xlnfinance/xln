import type { TokenDecimals } from '@xln/core/account/tx/units';
import { deriveSwapNetAuthorization } from '@xln/core/account/swap/swap-net-authorization';
import { SWAP_CONSTANTS } from '@xln/core/config/constants';
import { deriveSameOrderbookPriceBandBounds, resolveOrderbookPriceReference } from '@xln/core/books/swap/price-band';
import { amountInputText, formatAmount } from '../format';
import {
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapLotScaleForDecimals,
  getSwapPairDimensions,
  quoteAmountAtPriceForDecimals,
  type SwapTokenDimensions,
} from '@xln/core/books/swap/types';
import type { BookView } from './orderbook';

export function formatSwapFeePreview(gross: bigint, bps: number, decimals: TokenDecimals) {
  const { maxFee, minNetReceive } = deriveSwapNetAuthorization(gross, bps);
  return {
    bps,
    maxFee: amountInputText(maxFee, decimals),
    minNetReceive: amountInputText(minNetReceive, decimals),
  };
}

/** Round the hub's quote minimum up to whole exact lots, then express it in the asset being paid. */
export function smallestGiveAtPrice(priceTicks: bigint, dimensions: Required<SwapTokenDimensions>, minQuote = 0n): bigint {
  const { baseTokenDecimals, quoteTokenDecimals } = getSwapPairDimensions(dimensions.side, dimensions);
  const base = getSwapLotScaleForDecimals(baseTokenDecimals) *
    getSwapExactQuoteLotMultipleAtPriceForDimensions(baseTokenDecimals, quoteTokenDecimals, priceTicks);
  const quote = quoteAmountAtPriceForDecimals(baseTokenDecimals, quoteTokenDecimals, base, priceTicks);
  const lots = minQuote > 0n ? (minQuote + quote - 1n) / quote : 1n;
  return lots * (dimensions.side === 1 ? base : quote);
}

/** The same best-level indicative quote for native and web tickets. Execution still uses prepareSwapOrder. */
export function quoteAtBestLevel(
  book: BookView,
  giveTokenId: number,
  wantTokenId: number,
  give: bigint,
  baseDecimals: number,
  quoteDecimals: number,
  crossSourceIsBase?: boolean,
): { want: bigint; availableGive: bigint } | null {
  if (give <= 0n) return null;
  const buying =
    crossSourceIsBase !== undefined
      ? !crossSourceIsBase
      : giveTokenId === book.quoteTokenId && wantTokenId === book.baseTokenId;
  const selling =
    crossSourceIsBase !== undefined
      ? crossSourceIsBase
      : giveTokenId === book.baseTokenId && wantTokenId === book.quoteTokenId;
  if (!buying && !selling) return null;
  const level = buying ? book.asks[0] : book.bids[0];
  if (!level || level.size <= 0n || level.priceTicks <= 0n) return null;
  const cost = quoteAmountAtPriceForDecimals(baseDecimals, quoteDecimals, level.size, level.priceTicks);
  if (cost <= 0n) return null;
  return {
    want: buying ? (level.size * give) / cost : quoteAmountAtPriceForDecimals(baseDecimals, quoteDecimals, give, level.priceTicks),
    availableGive: buying ? cost : level.size,
  };
}

/** Compare the canonical planner's rounded order with the selected hub's published admission limit. */
export function swapMinimumError(
  book: Pick<BookView, 'minTradeSize' | 'quoteTokenId'>,
  giveTokenId: number,
  prepared: { effectiveGive: bigint; effectiveWant: bigint },
  quote: { decimals: TokenDecimals; symbol: string },
  crossSourceIsBase?: boolean,
): string | null {
  if (book.minTradeSize === null) return 'Waiting for the market minimum.';
  const isGivingQuote = crossSourceIsBase !== undefined ? !crossSourceIsBase : giveTokenId === book.quoteTokenId;
  const quoteAmount = isGivingQuote ? prepared.effectiveGive : prepared.effectiveWant;
  return quoteAmount < book.minTradeSize
    ? `Your order rounds down to ${formatAmount(quoteAmount, quote.decimals, quote.decimals)} ${quote.symbol}, below the market minimum of ${formatAmount(book.minTradeSize, quote.decimals, quote.decimals)} ${quote.symbol}.`
    : null;
}

/** Preview the Entity's same-market band; admission still validates its committed book. */
export function swapPriceBandError(book: Pick<BookView, 'bids' | 'asks'>, priceTicks: bigint): string | null {
  const { anchor } = resolveOrderbookPriceReference(book.bids[0]?.priceTicks ?? null, book.asks[0]?.priceTicks ?? null);
  // No policy is inferred for an empty remote book. The Entity owns that decision.
  if (anchor === null) return null;
  const { minAllowed, maxAllowed } = deriveSameOrderbookPriceBandBounds(anchor);
  return priceTicks < minAllowed || priceTicks > maxAllowed
    ? `Price must stay within ${SWAP_CONSTANTS.PRICE_REJECT_BPS / 100}% of the current orderbook.`
    : null;
}
