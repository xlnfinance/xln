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
  const diffBps = input.sellsBase
    ? Number(((input.priceTicks - best.priceTicks) * 10_000n) / best.priceTicks)
    : Number(((best.priceTicks - input.priceTicks) * 10_000n) / best.priceTicks);
  const gap = diffBps < 100 ? 'less than 1%' : `${Math.round(diffBps / 100)}%`;
  const side = input.sellsBase ? 'above' : 'below';
  return {
    kind: 'resting',
    settlementLabel: 'Rests in the book · cancel anytime',
    buttonAction: 'place',
    restingNote: `Your price is ${gap} ${side} the market. The order waits in the book until somebody accepts it. You can cancel it at any time.`,
  };
}
