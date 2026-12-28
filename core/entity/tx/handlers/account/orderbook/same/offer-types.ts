import type { BookState } from '../../../../../../books/swap';
import type { SameJurisdictionWorkingOrderbookOffer } from '../../../../../../books/swap/swap-execution';
import type { SameOrderTerms } from '../helpers';

export type MaterializedSameOffer = SameOrderTerms & { offer: SameJurisdictionWorkingOrderbookOffer };

export type PreparedSameOffer = MaterializedSameOffer & {
  book: BookState;
  bestBid: bigint | null;
  bestAsk: bigint | null;
};
