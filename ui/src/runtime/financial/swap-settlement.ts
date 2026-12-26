export type SameJurisdictionSettlement = Readonly<{
  kind: 'unknown' | 'resting' | 'crossing';
  settlementLabel: string;
  buttonAction: 'place' | 'swap';
  restingNote: string | null;
}>;

/**
 * Classifies how a same-Jurisdiction limit order behaves against the selected hub's book.
 * Never promises an immediate fill on a non-live book, empty opposite side, or non-crossing limit.
 */
export function describeSameJurisdictionSettlement(input: Readonly<{
  bookStatus: 'live' | 'syncing' | 'no-market' | 'unavailable';
  sellsBase: boolean;
  priceTicks: bigint;
  bestOppositeTicks: bigint | undefined;
}>): SameJurisdictionSettlement {
  if (input.bookStatus !== 'live') {
    return {
      kind: 'unknown',
      settlementLabel: 'Signed by you and the hub',
      buttonAction: 'swap',
      restingNote: null,
    };
  }
  const best = input.bestOppositeTicks;
  if (!best || best <= 0n) {
    return {
      kind: 'resting',
      settlementLabel: 'Rests in the book · cancel anytime',
      buttonAction: 'place',
      restingNote: 'No matching orders in the book yet. The order waits in the book until somebody accepts it. You can cancel it at any time.',
    };
  }
  const crosses = input.sellsBase ? input.priceTicks <= best : input.priceTicks >= best;
  if (crosses) {
    return {
      kind: 'crossing',
      settlementLabel: 'Fills now, up to the size in the book',
      buttonAction: 'swap',
      restingNote: null,
    };
  }
  const diffBps = input.sellsBase
    ? Number(((input.priceTicks - best) * 10_000n) / best)
    : Number(((best - input.priceTicks) * 10_000n) / best);
  const gap = diffBps < 100 ? 'less than 1%' : `${Math.round(diffBps / 100)}%`;
  const side = input.sellsBase ? 'above' : 'below';
  return {
    kind: 'resting',
    settlementLabel: 'Rests in the book · cancel anytime',
    buttonAction: 'place',
    restingNote: `Your price is ${gap} ${side} the market. The order waits in the book until somebody accepts it. You can cancel it at any time.`,
  };
}
