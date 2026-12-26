import { normalizeId } from './movement-projection';

export type SameJurisdictionSettlement = Readonly<{
  kind: 'unknown' | 'resting' | 'crossing';
  settlementLabel: string;
  buttonAction: 'place' | 'swap';
  restingNote: string | null;
}>;

export type SettlementBookLevel = Readonly<{
  priceTicks: bigint;
  own: boolean;
  ownerIds: readonly string[];
}>;

/**
 * Classifies how a same-Jurisdiction limit order behaves against the selected hub's book.
 * Never promises an immediate fill on a non-live book, empty opposite side, non-crossing limit,
 * or opposite level lacking proven external maker liquidity (e.g. own order subject to STP).
 */
export function describeSameJurisdictionSettlement(input: Readonly<{
  bookStatus: 'live' | 'syncing' | 'no-market' | 'unavailable';
  sellsBase: boolean;
  priceTicks: bigint;
  bestOpposite: SettlementBookLevel | undefined;
  ownEntityId: string;
}>): SameJurisdictionSettlement {
  if (input.bookStatus !== 'live') {
    return {
      kind: 'unknown',
      settlementLabel: 'Signed by you and the hub',
      buttonAction: 'swap',
      restingNote: null,
    };
  }
  const best = input.bestOpposite;
  if (!best || best.priceTicks <= 0n) {
    return {
      kind: 'resting',
      settlementLabel: 'Rests in the book · cancel anytime',
      buttonAction: 'place',
      restingNote: 'No matching orders in the book yet. The order waits in the book until somebody accepts it. You can cancel it at any time.',
    };
  }
  const crosses = input.sellsBase ? input.priceTicks <= best.priceTicks : input.priceTicks >= best.priceTicks;
  if (crosses) {
    const own = normalizeId(input.ownEntityId);
    const hasOwnOrder = best.own || best.ownerIds.some(id => normalizeId(id) === own);
    const hasExternalLiquidity = best.ownerIds.some(id => {
      const normalized = normalizeId(id);
      return Boolean(normalized) && normalized !== own;
    });
    if (!own || hasOwnOrder || !hasExternalLiquidity) {
      return {
        kind: 'unknown',
        settlementLabel: 'Signed by you and the hub',
        buttonAction: 'swap',
        restingNote: null,
      };
    }
    return {
      kind: 'crossing',
      settlementLabel: 'Fills now, up to the size in the book',
      buttonAction: 'swap',
      restingNote: null,
    };
  }
  const diffTicks = input.sellsBase
    ? input.priceTicks - best.priceTicks
    : best.priceTicks - input.priceTicks;
  const side = input.sellsBase ? 'above' : 'below';
  // Exact BigInt half-up rounding: <0.1% -> "just", 0.1%..<1% -> 1 decimal (or "1%"), >=1% -> whole %.
  let gapLabel: string;
  if (diffTicks * 1_000n < best.priceTicks) {
    gapLabel = `just ${side} the market`;
  } else if (diffTicks * 100n < best.priceTicks) {
    const tenths = Number((diffTicks * 1_000n + best.priceTicks / 2n) / best.priceTicks);
    gapLabel = tenths >= 10 ? `1% ${side} the market` : `${(tenths / 10).toFixed(1)}% ${side} the market`;
  } else {
    const whole = Number((diffTicks * 100n + best.priceTicks / 2n) / best.priceTicks);
    gapLabel = `${whole}% ${side} the market`;
  }
  return {
    kind: 'resting',
    settlementLabel: 'Rests in the book · cancel anytime',
    buttonAction: 'place',
    restingNote: `Your price is ${gapLabel}. The order waits in the book until somebody accepts it. You can cancel it at any time.`,
  };
}
