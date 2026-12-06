import { asOfferId, compareCanonicalText, type OfferId } from '../../books/swap/swap-keys';

export interface SwapOwnerSideLike {
  makerIsLeft: boolean;
}

export function sortTransformerEntries<TKey extends string, T>(
  entries: Iterable<[TKey, T]>,
): Array<[TKey, T]> {
  return Array.from(entries).sort((left, right) => compareCanonicalText(left[0], right[0]));
}

export function buildPositionalSwapFillBuckets<TKey extends string, T extends SwapOwnerSideLike, TFill>(
  entries: Iterable<[TKey, T]>,
  fillsByOfferId: ReadonlyMap<OfferId, TFill>,
): { leftSwapFills: TFill[]; rightSwapFills: TFill[] } {
  const leftSwapFills: TFill[] = [];
  const rightSwapFills: TFill[] = [];

  for (const [offerId, offer] of sortTransformerEntries(entries)) {
    const fill = fillsByOfferId.get(asOfferId(String(offerId)));
    if (fill === undefined) {
      throw new Error(`MISSING_SWAP_FILL_FOR_OFFER:${String(offerId)}`);
    }
    if (offer.makerIsLeft) {
      rightSwapFills.push(fill);
    } else {
      leftSwapFills.push(fill);
    }
  }

  return { leftSwapFills, rightSwapFills };
}
