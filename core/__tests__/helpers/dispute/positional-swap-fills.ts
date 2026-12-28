import { asOfferId, type OfferId } from '../../../books/swap/swap-keys';
import { sortTransformerEntries } from '../../../protocol/transform/transformer-ordering';

interface SwapOwnerSideLike {
  makerIsLeft: boolean;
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
