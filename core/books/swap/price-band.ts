import { SWAP_CONSTANTS } from '../../config/constants';

export const deriveSameOrderbookPriceBandBounds = (
  anchor: bigint,
): Readonly<{ minAllowed: bigint; maxAllowed: bigint }> => {
  if (typeof anchor !== 'bigint' || anchor <= 0n) throw new Error('ORDERBOOK_PRICE_BAND_ANCHOR_INVALID');
  const offset = (anchor * BigInt(SWAP_CONSTANTS.PRICE_REJECT_BPS)) / BigInt(SWAP_CONSTANTS.BPS_BASE);
  return { minAllowed: anchor - offset, maxAllowed: anchor + offset };
};

/** Canonical market anchor; the Entity alone adds its committed policy for an empty book. */
export const resolveOrderbookPriceReference = (
  bestBid: bigint | null,
  bestAsk: bigint | null,
): Readonly<{ anchor: bigint | null; label: string }> => {
  if (bestBid !== null && (typeof bestBid !== 'bigint' || bestBid <= 0n)) {
    throw new Error('ORDERBOOK_PRICE_REFERENCE_BID_INVALID');
  }
  if (bestAsk !== null && (typeof bestAsk !== 'bigint' || bestAsk <= 0n)) {
    throw new Error('ORDERBOOK_PRICE_REFERENCE_ASK_INVALID');
  }
  if (bestBid !== null && bestAsk !== null) {
    if (bestBid > bestAsk) throw new Error('ORDERBOOK_PRICE_REFERENCE_CROSSED');
    return { anchor: (bestBid + bestAsk) / 2n, label: 'midpoint' };
  }
  if (bestBid !== null) return { anchor: bestBid, label: 'bestBid' };
  if (bestAsk !== null) return { anchor: bestAsk, label: 'bestAsk' };
  return { anchor: null, label: 'unanchored' };
};
