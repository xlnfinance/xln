import type { BookState } from '../../../../../books/swap';
import type { CrossJurisdictionFillInstruction } from '../../../../../extensions/cross-j/orderbook';
import type { AccountTxTarget } from './queue';

export type { SwapCancelEvent, SwapCancelRequestEvent, SwapOfferEvent } from '../../../../../account/tx/apply-types';

export interface MatchResult {
  accountTxs: AccountTxTarget[];
  crossJurisdictionFills: CrossJurisdictionFillInstruction[];
  bookUpdates: { pairId: string; book: BookState }[];
}
